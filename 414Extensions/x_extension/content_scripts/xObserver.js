// 414Extensions/x_extension/content_scripts/xObserver.js
(function() {
    if (window.XObserverInjected) return;
    window.XObserverInjected = true;

    const DWELL_TIME_MS = 1200;
    const VISIBILITY_THRESHOLD = 0.6;
    const SEEN_FLUSH_MS = 2000;
    const MAX_LOCAL_MARKED_SEEN = 1000;
    const MAX_PENDING_SEEN_META = 25;
    const MAX_LOCAL_USER_CACHE = 2000;
    const USER_LOOKUP_FAIL_COOLDOWN_MS = 60 * 1000;
    const HYDRATION_FAIL_COOLDOWN_MS = 60 * 1000;

    const processedElements = new WeakSet();
    const inflightElements = new WeakSet();
    const observedTweets = new WeakSet();
    const localUserCache = new Map(); // screenNameLower -> userData
    const inflightScreenNames = new Map(); // screenNameLower -> Array<{ elem, filterTarget }>
    const failedUserLookupUntil = new Map(); // screenNameLower -> timestampMs
    const failedHydrationUntil = new Map(); // tweetId -> timestampMs
    const dwellTimers = new Map(); // tweetId -> timerId
    const locallyMarkedSeen = new Set();
    const dismissedLocalCommentIdsMap = new Map(); // tweetId -> Set<string>
    const pendingSeenQueue = new Set();
    const pendingSeenMetaMap = {}; // tweetId -> TweetMeta
    let cachedSettings = null;
    let hasHydratedStorageCache = false;
    let lastForcedFeedCheckMs = 0;

    function setLocalUserCache(screenNameLower, userData) {
        if (!screenNameLower || !userData || typeof userData !== 'object' || userData.error) return;
        const key = String(screenNameLower).toLowerCase();
        if (localUserCache.has(key)) {
            localUserCache.delete(key);
        } else if (localUserCache.size >= MAX_LOCAL_USER_CACHE) {
            localUserCache.delete(localUserCache.keys().next().value);
        }
        localUserCache.set(key, userData);
    }

    function isUserLookupOnCooldown(screenNameLower) {
        const until = failedUserLookupUntil.get(screenNameLower);
        if (!until) return false;
        if (Date.now() < until) return true;
        failedUserLookupUntil.delete(screenNameLower);
        return false;
    }

    function markUserLookupFailed(screenNameLower) {
        if (!screenNameLower) return;
        if (failedUserLookupUntil.size >= 1000) {
            failedUserLookupUntil.delete(failedUserLookupUntil.keys().next().value);
        }
        failedUserLookupUntil.set(screenNameLower, Date.now() + USER_LOOKUP_FAIL_COOLDOWN_MS);
    }

    function isHydrationOnCooldown(tweetId) {
        const until = failedHydrationUntil.get(tweetId);
        if (!until) return false;
        if (Date.now() < until) return true;
        failedHydrationUntil.delete(tweetId);
        return false;
    }

    function markHydrationFailed(tweetId) {
        if (!tweetId) return;
        if (failedHydrationUntil.size >= 1000) {
            failedHydrationUntil.delete(failedHydrationUntil.keys().next().value);
        }
        failedHydrationUntil.set(tweetId, Date.now() + HYDRATION_FAIL_COOLDOWN_MS);
    }

    function addLocallyMarkedSeen(tweetId) {
        if (!tweetId) return;
        if (locallyMarkedSeen.has(tweetId)) {
            locallyMarkedSeen.delete(tweetId);
        }
        locallyMarkedSeen.add(tweetId);
        while (locallyMarkedSeen.size > MAX_LOCAL_MARKED_SEEN) {
            const oldest = locallyMarkedSeen.values().next().value;
            if (oldest === undefined) break;
            locallyMarkedSeen.delete(oldest);
        }
    }

    let observer = null;
    let tweetIntersectionObserver = null;
    let scanTimeout = null;
    let flushSeenTimeout = null;
    let isFriendsSyncActive = true;

    function isContextValid() {
        try {
            return !!(chrome.runtime && chrome.runtime.id);
        } catch (e) {
            return false;
        }
    }

    function safeHasError() {
        try {
            return !!(chrome.runtime && chrome.runtime.lastError);
        } catch (e) {
            return true;
        }
    }

    function extractScreenNameFromUserCell(userCell) {
        if (!userCell) return null;
        // 1. Look for UserAvatar-Container-{username} testid
        const avatar = userCell.querySelector ? userCell.querySelector('[data-testid^="UserAvatar-Container-"]') : null;
        if (avatar) {
            const tid = avatar.getAttribute('data-testid');
            const match = tid ? tid.match(/UserAvatar-Container-(.+)/) : null;
            if (match && match[1]) return match[1];
        }

        // 2. Look for links containing /username
        const links = userCell.querySelectorAll ? userCell.querySelectorAll('a[href^="/"]') : [];
        for (const link of links) {
            const href = link.getAttribute('href');
            if (href && !href.includes('/status/') && !href.includes('/i/') && !href.includes('/search')) {
                const parts = href.split('?')[0].split('/').filter(Boolean);
                if (parts.length === 1 && /^[a-zA-Z0-9_]{1,15}$/.test(parts[0])) {
                    const invalid = ['home', 'explore', 'notifications', 'messages', 'search', 'settings', 'i', 'compose'];
                    if (!invalid.includes(parts[0].toLowerCase())) return parts[0];
                }
            }
        }

        // 3. Fallback: Search text content for @handle
        const match = userCell.textContent ? userCell.textContent.match(/@([a-zA-Z0-9_]{1,15})/) : null;
        if (match) {
            return match[1];
        }
        return null;
    }

    function extractTweetIdFromArticle(article) {
        if (!article) return null;
        if (article.dataset && article.dataset.xTweetId) return article.dataset.xTweetId;
        if (article.getAttribute) {
            const directId = article.getAttribute('data-tweet-id') || article.getAttribute('data-x-tweet-id');
            if (directId) return directId;
        }
        if (!article.querySelector) return null;

        // 1. Primary: look for the timestamp permalink in the outer tweet header
        const timeLinks = article.querySelectorAll('a[href*="/status/"] time');
        for (const timeEl of timeLinks) {
            if (timeEl.closest && timeEl.closest('.x-force-comments-section')) continue;
            const link = timeEl.closest('a[href*="/status/"]');
            if (link) {
                const href = link.getAttribute('href') || '';
                const match = href.match(/\/status\/(\d+)/);
                if (match && match[1]) return match[1];
            }
        }

        // 2. Fallback: any /status/ link inside the article
        const statusLinks = article.querySelectorAll('a[href*="/status/"]');
        for (const link of statusLinks) {
            if (link.closest && link.closest('.x-force-comments-section')) continue;
            const href = link.getAttribute('href') || '';
            const match = href.match(/\/status\/(\d+)/);
            if (match && match[1]) return match[1];
        }

        return null;
    }

    function extractAuthorNameFromHeader(headerElem, screenName) {
        if (!headerElem) return '';
        const spans = headerElem.querySelectorAll ? headerElem.querySelectorAll('span') : [];
        for (const span of spans) {
            if (span.closest && span.closest('.x-location-inline-badge')) continue;
            const txt = (span.textContent || '').trim();
            if (!txt || txt.startsWith('@') || txt === '·') continue;
            if (screenName && txt.toLowerCase() === `@${screenName.toLowerCase()}`) continue;
            return txt;
        }
        return screenName || '';
    }

    function extractTextWithEmojiAlts(elem) {
        if (!elem) return '';
        let out = '';
        const walk = (node) => {
            if (!node) return;
            if (node.nodeType === 3) {
                out += node.nodeValue || '';
            } else if (node.nodeType === 1) {
                if (node.tagName === 'IMG' && node.getAttribute('alt')) {
                    out += node.getAttribute('alt');
                } else {
                    const children = node.childNodes || [];
                    for (let i = 0; i < children.length; i++) {
                        walk(children[i]);
                    }
                }
            }
        };
        walk(elem);
        return out.trim();
    }

    function isHttpUrl(url) {
        return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
    }

    function getMediaThumbKey(url) {
        if (!url || typeof url !== 'string') return '';
        const noQuery = url.split('?')[0].trim();
        const vidMatch = noQuery.match(/\/(?:ext_tw_video_thumb|amplify_video_thumb|ext_tw_video|amplify_video|tweet_video)\/(\d+)/);
        if (vidMatch && vidMatch[1]) return `video:${vidMatch[1]}`;
        const mediaMatch = noQuery.match(/\/media\/([A-Za-z0-9_-]+)/);
        if (mediaMatch && mediaMatch[1]) return `media:${mediaMatch[1]}`;
        return noQuery.replace(/\.(jpg|jpeg|png|webp|gif|mp4)$/i, '');
    }

    function metaHasMissingVideoUrl(meta) {
        if (!meta || typeof meta !== 'object') return false;
        const lists = [meta.media, meta.quotedTweet && meta.quotedTweet.media];
        for (const list of lists) {
            if (!Array.isArray(list)) continue;
            for (const item of list) {
                if (!item || typeof item !== 'object') continue;
                if ((item.type === 'video' || item.type === 'animated_gif') && !isHttpUrl(item.videoUrl)) {
                    return true;
                }
            }
        }
        return false;
    }

    const pendingMediaVariantRequests = new Map();
    let mediaVariantReqSeq = 1;

    function requestMainWorldVideoVariants(tweetId, timeoutMs = 150) {
        if (!tweetId || typeof window === 'undefined' || typeof window.postMessage !== 'function') {
            return Promise.resolve(null);
        }
        const requestId = `mv_${mediaVariantReqSeq++}_${Date.now()}`;
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                pendingMediaVariantRequests.delete(requestId);
                resolve(null);
            }, timeoutMs);
            pendingMediaVariantRequests.set(requestId, { resolve, timer });
            try {
                window.postMessage({
                    type: 'X_REQUEST_MEDIA_VARIANTS',
                    payload: { requestId, tweetId: String(tweetId) }
                }, '*');
            } catch (e) {
                clearTimeout(timer);
                pendingMediaVariantRequests.delete(requestId);
                resolve(null);
            }
        });
    }

    function mergeVideoVariantsIntoList(existingList = [], incomingList = []) {
        if (!Array.isArray(incomingList) || incomingList.length === 0) return existingList || [];
        const base = Array.isArray(existingList) ? existingList.map(item => ({ ...item })) : [];
        const incomingByKey = new Map();
        for (const inc of incomingList) {
            if (!inc || !isHttpUrl(inc.videoUrl)) continue;
            const key = getMediaThumbKey(inc.posterUrl || inc.url || inc.videoUrl);
            if (key) incomingByKey.set(key, inc);
        }
        let matchedAny = false;
        let vidCursor = 0;
        const incomingVideos = incomingList.filter(inc => inc && isHttpUrl(inc.videoUrl));
        for (let i = 0; i < base.length; i++) {
            const cur = base[i];
            if (!cur || (cur.type !== 'video' && cur.type !== 'animated_gif')) continue;
            if (isHttpUrl(cur.videoUrl)) {
                vidCursor++;
                continue;
            }
            const key = getMediaThumbKey(cur.posterUrl || cur.url || cur.videoUrl);
            const match = (key && incomingByKey.get(key)) || incomingVideos[vidCursor];
            vidCursor++;
            if (match && isHttpUrl(match.videoUrl)) {
                cur.videoUrl = match.videoUrl;
                if (!isHttpUrl(cur.posterUrl) && isHttpUrl(match.posterUrl)) {
                    cur.posterUrl = match.posterUrl;
                }
                if (!isHttpUrl(cur.url)) {
                    cur.url = cur.posterUrl || cur.videoUrl;
                }
                matchedAny = true;
            }
        }
        if (!matchedAny && base.length === 0) {
            return incomingVideos.slice(0, 4);
        }
        return base;
    }

    async function enrichMetaWithMainWorldVideoUrls(article, tweetId, meta) {
        if (!meta || !article || !article.querySelector) return meta;
        if (typeof document === 'undefined' || !document.getElementById || !document.getElementById('react-root')) return meta;
        if (!article.querySelector('video') || !metaHasMissingVideoUrl(meta)) return meta;
        const res = await requestMainWorldVideoVariants(tweetId);
        if (!res) return meta;
        const nextMeta = { ...meta };
        if (Array.isArray(res.media) && res.media.length > 0) {
            nextMeta.media = mergeVideoVariantsIntoList(nextMeta.media, res.media);
        }
        if (nextMeta.quotedTweet && Array.isArray(res.quotedMedia) && res.quotedMedia.length > 0) {
            nextMeta.quotedTweet = {
                ...nextMeta.quotedTweet,
                media: mergeVideoVariantsIntoList(nextMeta.quotedTweet.media, res.quotedMedia)
            };
        }
        return nextMeta;
    }

    function extractTweetMetadataFromArticle(article, tweetId) {
        if (!article || !article.querySelector) return null;
        if (article._xPostItem && article._xPostItem.meta && (article._xPostItem.meta.screenName || article._xPostItem.meta.isHydrated)) {
            return article._xPostItem.meta;
        }
        const id = tweetId || extractTweetIdFromArticle(article);
        if (!id) return null;

        const isInForceComments = (el) => Boolean(el && el.closest && el.closest('.x-force-comments-section'));
        const allHeaders = Array.from(article.querySelectorAll('[data-testid="User-Name"], [data-testid="UserName"]'))
            .filter(el => !isInForceComments(el));
        const headerElem = allHeaders[0] || null;
        const qHeaderFromList = allHeaders.length > 1 ? allHeaders[1] : null;

        const screenName = extractScreenNameFromUserCell(headerElem) || '';
        const authorName = extractAuthorNameFromHeader(headerElem, screenName);

        // Identify the inner quoted tweet card container (if present) without matching outer avatars/links
        let quoteCard = article.querySelector('.x-friend-card-quote');
        if (!quoteCard && qHeaderFromList) {
            const roleLink = qHeaderFromList.closest ? qHeaderFromList.closest('[role="link"]') : null;
            if (roleLink && article.contains(roleLink) && roleLink !== article && (!headerElem || !roleLink.contains(headerElem))) {
                quoteCard = roleLink;
            } else {
                let curr = qHeaderFromList;
                while (curr.parentElement && curr.parentElement !== article && (!headerElem || !curr.parentElement.contains(headerElem))) {
                    curr = curr.parentElement;
                }
                if (curr !== qHeaderFromList) {
                    quoteCard = curr;
                }
            }
        }
        if (!quoteCard) {
            const roleLinks = article.querySelectorAll('[role="link"]');
            for (const rl of roleLinks) {
                if (isInForceComments(rl)) continue;
                if (headerElem && rl.contains && rl.contains(headerElem)) continue;
                if (rl.querySelector && (rl.querySelector('[data-testid="User-Name"], [data-testid="UserName"]') || rl.querySelector('[data-testid="tweetText"]'))) {
                    quoteCard = rl;
                    break;
                }
            }
        }

        const isVerified = Boolean(
            headerElem && headerElem.querySelector && headerElem.querySelector('[data-testid="icon-verified"], .x-friend-card-verified-icon')
        );

        let avatarUrl = '';
        const avatarImgs = article.querySelectorAll('[data-testid^="UserAvatar-Container-"] img[src], img[src*="profile_images"], img.x-friend-card-avatar');
        for (const img of avatarImgs) {
            if (isInForceComments(img)) continue;
            if (quoteCard && quoteCard.contains && quoteCard.contains(img)) continue;
            avatarUrl = (img.getAttribute('src') || '').replace('_normal.', '_bigger.');
            if (avatarUrl) break;
        }

        let createdAt = null;
        const timeElements = article.querySelectorAll('a[href*="/status/"] time[datetime], time[datetime]');
        for (const tEl of timeElements) {
            if (isInForceComments(tEl)) continue;
            if (quoteCard && quoteCard.contains && quoteCard.contains(tEl)) continue;
            createdAt = tEl.getAttribute('datetime') || null;
            if (createdAt) break;
        }

        let text = '';
        const tweetTextNodes = article.querySelectorAll('[data-testid="tweetText"]');
        for (const tNode of tweetTextNodes) {
            if (isInForceComments(tNode)) continue;
            if (quoteCard && quoteCard.contains && quoteCard.contains(tNode)) continue;
            text = extractTextWithEmojiAlts(tNode);
            if (text) break;
        }

        // Media attachments (photos & videos on outer tweet only)
        const media = [];
        const photoImgs = article.querySelectorAll('[data-testid="tweetPhoto"] img[src]');
        for (const img of photoImgs) {
            if (isInForceComments(img)) continue;
            if (quoteCard && quoteCard.contains && quoteCard.contains(img)) continue;
            const src = img.getAttribute('src') || '';
            if (src && !src.includes('profile_images') && !src.includes('/emoji/')) {
                media.push({ type: 'photo', url: src });
            }
        }
        const videos = article.querySelectorAll('video');
        for (const vid of videos) {
            if (isInForceComments(vid)) continue;
            if (quoteCard && quoteCard.contains && quoteCard.contains(vid)) continue;
            const rawPoster = vid.getAttribute('poster') || '';
            const rawSrc = vid.getAttribute('src') || '';
            const safePoster = isHttpUrl(rawPoster) ? rawPoster : '';
            const safeVideo = isHttpUrl(rawSrc) && !/\.m3u8(\?|$)/i.test(rawSrc) ? rawSrc : '';
            if (safePoster || safeVideo) {
                media.push({
                    type: 'video',
                    posterUrl: safePoster,
                    url: safePoster || safeVideo,
                    videoUrl: safeVideo
                });
            }
        }

        // Quoted tweet summary if present
        let quotedTweet = null;
        if (quoteCard) {
            const qHeader = qHeaderFromList || (quoteCard.querySelector ? quoteCard.querySelector('[data-testid="User-Name"], [data-testid="UserName"], .x-friend-card-quote-header') : null);
            const qTextEl = quoteCard.querySelector ? quoteCard.querySelector('[data-testid="tweetText"]') : null;
            const qAvatarImg = quoteCard.querySelector ? quoteCard.querySelector('img[src*="profile_images"], img.x-friend-card-quote-avatar') : null;
            const qAvatarUrl = (qAvatarImg ? (qAvatarImg.getAttribute('src') || '') : '').replace('_normal.', '_bigger.');
            const qIsVerified = Boolean(
                (qHeader && qHeader.querySelector && qHeader.querySelector('[data-testid="icon-verified"], .x-friend-card-verified-icon')) ||
                (quoteCard.querySelector && quoteCard.querySelector('[data-testid="icon-verified"], .x-friend-card-verified-icon'))
            );
            const qTimeEl = quoteCard.querySelector ? quoteCard.querySelector('time[datetime]') : null;
            const qCreatedAt = qTimeEl ? (qTimeEl.getAttribute('datetime') || null) : null;
            let qId = '';
            if (quoteCard.querySelectorAll) {
                const qLinks = quoteCard.querySelectorAll('a[href*="/status/"]');
                for (const ql of qLinks) {
                    const href = ql.getAttribute('href') || '';
                    const m = href.match(/\/status\/(\d+)/);
                    if (m && m[1] && m[1] !== id) {
                        qId = m[1];
                        break;
                    }
                }
            }
            const qMedia = [];
            if (quoteCard.querySelectorAll) {
                const qPhotos = quoteCard.querySelectorAll('[data-testid="tweetPhoto"] img[src]');
                for (const qImg of qPhotos) {
                    const src = qImg.getAttribute('src') || '';
                    if (src && !src.includes('profile_images') && !src.includes('/emoji/')) {
                        qMedia.push({ type: 'photo', url: src });
                    }
                }
                const qVideos = quoteCard.querySelectorAll('video');
                for (const qVid of qVideos) {
                    const rawPoster = qVid.getAttribute('poster') || '';
                    const rawSrc = qVid.getAttribute('src') || '';
                    const safePoster = isHttpUrl(rawPoster) ? rawPoster : '';
                    const safeVideo = isHttpUrl(rawSrc) && !/\.m3u8(\?|$)/i.test(rawSrc) ? rawSrc : '';
                    if (safePoster || safeVideo) {
                        qMedia.push({
                            type: 'video',
                            posterUrl: safePoster,
                            url: safePoster || safeVideo,
                            videoUrl: safeVideo
                        });
                    }
                }
            }

            if (qHeader || qTextEl || qMedia.length > 0) {
                const qScreenName = extractScreenNameFromUserCell(qHeader) || extractScreenNameFromUserCell(quoteCard) || '';
                const qAuthorName = extractAuthorNameFromHeader(qHeader, qScreenName);
                const qText = extractTextWithEmojiAlts(qTextEl);
                if (qScreenName || qAuthorName || qText || qMedia.length > 0) {
                    quotedTweet = {
                        id: qId,
                        screenName: qScreenName,
                        authorName: qAuthorName,
                        avatarUrl: qAvatarUrl,
                        isVerified: qIsVerified,
                        createdAt: qCreatedAt,
                        text: qText,
                        media: qMedia.slice(0, 4)
                    };
                }
            }
        }

        const permalink = screenName
            ? `https://x.com/${screenName}/status/${id}`
            : `https://x.com/i/status/${id}`;

        return {
            id,
            screenName,
            authorName,
            avatarUrl,
            isVerified,
            text,
            media: media.slice(0, 4),
            quotedTweet,
            createdAt,
            permalink,
            updatedAt: Date.now()
        };
    }

    let cachedTimelineData = {
        timelinePosts: [],
        unseenForcedPosts: [],
        connectedFriends: []
    };
    let hasLoadedTimelineOnce = false;
    let lastTimelineFetchMs = 0;
    let checkedTweetsGeneration = 1;
    const inflightHydrateIds = new Set();

    function observeTimelineArticles() {
        ensureIntersectionObserver();
        if (!tweetIntersectionObserver) return;
        const customArticles = document.querySelectorAll('#x-friends-timeline-root article[data-testid="tweet"], #x-forced-home-feed article[data-testid="tweet"]');
        customArticles.forEach(article => {
            const tweetId = extractTweetIdFromArticle(article);
            if (!tweetId) return;
            article.dataset.xTweetId = tweetId;
            if (!observedTweets.has(article)) {
                observedTweets.add(article);
                tweetIntersectionObserver.observe(article);
            }
        });
    }

    function recordTweetSeen(tweetId, article = null) {
        if (!tweetId || !isFriendsSyncActive || !isContextValid()) return;
        if (locallyMarkedSeen.has(tweetId)) {
            if (article && article.classList && article.classList.contains('x-friend-tweet-card') && !article.classList.contains('is-seen-by-me')) {
                if (window.XLocationUI && typeof window.XLocationUI.markCardSeenInDOM === 'function') {
                    window.XLocationUI.markCardSeenInDOM(tweetId);
                }
            }
            return;
        }

        const liveArticle = (article && article.isConnected)
            ? article
            : (document.querySelector(`article[data-tweet-id="${tweetId}"], article[data-x-tweet-id="${tweetId}"]`) || article);

        if (liveArticle && !pendingSeenMetaMap[tweetId] && Object.keys(pendingSeenMetaMap).length < MAX_PENDING_SEEN_META) {
            const meta = (liveArticle._xPostItem && liveArticle._xPostItem.meta && liveArticle._xPostItem.meta.screenName)
                ? liveArticle._xPostItem.meta
                : extractTweetMetadataFromArticle(liveArticle, tweetId);
            if (meta && (meta.screenName || meta.text || (Array.isArray(meta.media) && meta.media.length > 0))) {
                pendingSeenMetaMap[tweetId] = meta;
            }
        }

        if (window.XLocationUI && typeof window.XLocationUI.markCardSeenInDOM === 'function') {
            window.XLocationUI.markCardSeenInDOM(tweetId);
        }

        // Update cachedTimelineData in-memory so seen state and badge stay in sync without removing on-screen cards
        if (Array.isArray(cachedTimelineData.timelinePosts)) {
            const item = cachedTimelineData.timelinePosts.find(p => p.tweetId === tweetId);
            if (item) item.isSeenByMe = true;
        }
        if (Array.isArray(cachedTimelineData.unseenForcedPosts)) {
            const forcedItem = cachedTimelineData.unseenForcedPosts.find(p => p.tweetId === tweetId);
            if (forcedItem && !forcedItem.isSeenByMe) {
                forcedItem.isSeenByMe = true;
                const tabList = findHomeTabList();
                if (tabList && window.XLocationUI && typeof window.XLocationUI.ensureFriendsTimelineTab === 'function') {
                    window.XLocationUI.ensureFriendsTimelineTab(tabList, cachedTimelineData);
                }
            }
        }

        addLocallyMarkedSeen(tweetId);
        pendingSeenQueue.add(tweetId);

        if (!flushSeenTimeout) {
            flushSeenTimeout = setTimeout(flushPendingSeenTweets, SEEN_FLUSH_MS);
        }
    }

    function flushPendingSeenTweets() {
        flushSeenTimeout = null;
        if (!isContextValid() || pendingSeenQueue.size === 0) return;

        const batch = Array.from(pendingSeenQueue);
        const tweetMetaMap = {};
        for (const id of batch) {
            if (pendingSeenMetaMap[id]) {
                tweetMetaMap[id] = pendingSeenMetaMap[id];
                delete pendingSeenMetaMap[id];
            }
        }
        pendingSeenQueue.clear();

        try {
            chrome.runtime.sendMessage({
                action: 'X_MARK_TWEETS_SEEN',
                payload: { tweetIds: batch, tweetMetaMap }
            }, () => {
                if (safeHasError()) return;
            });
        } catch (err) {
            // Ignore invalidated context errors
        }
    }

    function isLocallyDismissedPost(postItem) {
        if (!postItem) return false;
        const tid = String(postItem.tweetId || postItem);
        if (!tid || !dismissedLocalCommentIdsMap.has(tid)) return false;
        const dismissedCids = dismissedLocalCommentIdsMap.get(tid);
        const comments = Array.isArray(postItem.comments) ? postItem.comments : [];
        for (let i = 0; i < comments.length; i++) {
            const c = comments[i];
            if (c && !c.isMe && c.id && !dismissedCids.has(c.id)) {
                return false;
            }
        }
        return true;
    }

    function recordLocalDismissal(tid, explicitCommentIds = null) {
        const normId = String(tid || '').trim();
        if (!normId) return;
        let set = dismissedLocalCommentIdsMap.get(normId);
        if (!set) {
            set = new Set();
            dismissedLocalCommentIdsMap.set(normId, set);
        }
        if (Array.isArray(explicitCommentIds)) {
            explicitCommentIds.forEach(cid => {
                if (cid) set.add(String(cid));
            });
        }
        const lists = [
            cachedTimelineData && cachedTimelineData.unseenForcedPosts,
            cachedTimelineData && cachedTimelineData.timelinePosts
        ];
        for (const list of lists) {
            if (!Array.isArray(list)) continue;
            const post = list.find(p => p && String(p.tweetId) === normId);
            if (post && Array.isArray(post.comments)) {
                post.comments.forEach(c => {
                    if (c && !c.isMe && c.id) set.add(c.id);
                });
            }
        }
    }

    function updateAllDomCommentSections(tweetId, comments, isForcedFlag = true, fallbackMeta = null) {
        if (!window.XLocationUI || typeof window.XLocationUI.renderForceCommentsSection !== 'function') return;
        const cards = document.querySelectorAll(`article[data-tweet-id="${tweetId}"], article[data-x-tweet-id="${tweetId}"]`);
        cards.forEach(card => {
            const btn = card.querySelector('.x-force-friend-btn');
            const isForced = Boolean(
                isForcedFlag ||
                (btn && (btn.classList.contains('is-forced') || btn.classList.contains('is-friend-forced'))) ||
                card.classList.contains('is-forced-card')
            );
            window.XLocationUI.renderForceCommentsSection(card, tweetId, {
                isForced,
                comments,
                onAddComment: handleAddForceComment,
                onDeleteComment: handleDeleteForceComment,
                meta: fallbackMeta || (card._xPostItem && card._xPostItem.meta) || null
            });
        });
    }

    function rollbackFailedPendingComments(tweetId, clearType = 'all') {
        if (!tweetId) return;
        const cards = document.querySelectorAll(`article[data-tweet-id="${tweetId}"], article[data-x-tweet-id="${tweetId}"]`);
        cards.forEach(card => {
            const btn = card.querySelector('.x-force-friend-btn');
            const isForced = Boolean(
                (btn && (btn.classList.contains('is-forced') || btn.classList.contains('is-friend-forced'))) ||
                card.classList.contains('is-forced-card')
            );
            const sections = card.querySelectorAll('.x-force-comments-section');
            sections.forEach(sec => {
                if (clearType === 'all' || clearType === 'adds') {
                    sec._xPendingAdds = [];
                }
                if ((clearType === 'all' || clearType === 'deletes') && sec._xPendingDeletes instanceof Map) {
                    sec._xPendingDeletes.clear();
                }
                if (window.XLocationUI && typeof window.XLocationUI.renderForceCommentsSection === 'function') {
                    const opts = sec._xCommentOptions || {};
                    window.XLocationUI.renderForceCommentsSection(card, tweetId, {
                        isForced,
                        comments: Array.isArray(opts.comments) ? opts.comments : undefined,
                        onAddComment: handleAddForceComment,
                        onDeleteComment: handleDeleteForceComment,
                        meta: opts.meta || (card._xPostItem && card._xPostItem.meta) || null
                    });
                }
            });
        });
    }

    function handleAddForceComment(tweetId, text, article = null, fallbackMeta = null) {
        if (!tweetId || !isContextValid()) return;
        const cleanText = typeof text === 'string' ? text.trim() : '';
        if (!cleanText) return;
        const baseMeta = (fallbackMeta && fallbackMeta.screenName)
            ? fallbackMeta
            : (article ? extractTweetMetadataFromArticle(article, tweetId) : fallbackMeta);
        locallyMarkedSeen.add(tweetId);
        const sendComment = (meta) => {
            try {
                chrome.runtime.sendMessage({
                    action: 'X_ADD_FORCE_COMMENT',
                    payload: { tweetId, text: cleanText, meta }
                }, (response) => {
                    if (safeHasError() || !response || !response.success) {
                        rollbackFailedPendingComments(tweetId, 'adds');
                        const errMsg = response && response.error
                            ? `Failed to send comment: ${response.error}`
                            : 'Failed to send comment — try reloading the extension';
                        if (window.XLocationUI && typeof window.XLocationUI.showToast === 'function') {
                            window.XLocationUI.showToast(errMsg);
                        }
                        syncFriendsTimelineUI(true);
                        return;
                    }
                    if (Array.isArray(response.comments)) {
                        updateAllDomCommentSections(tweetId, response.comments, true, meta);
                    }
                    checkedTweetsGeneration++;
                    syncFriendsTimelineUI(true);
                });
            } catch (e) {
                rollbackFailedPendingComments(tweetId, 'adds');
                if (window.XLocationUI && typeof window.XLocationUI.showToast === 'function') {
                    window.XLocationUI.showToast('Failed to send comment — try reloading the extension');
                }
            }
        };
        const needsLookup = Boolean(
            article && article.querySelector && article.querySelector('video') &&
            metaHasMissingVideoUrl(baseMeta) &&
            typeof document !== 'undefined' && document.getElementById && document.getElementById('react-root')
        );
        if (needsLookup) {
            enrichMetaWithMainWorldVideoUrls(article, tweetId, baseMeta).then(sendComment).catch(() => sendComment(baseMeta));
        } else {
            sendComment(baseMeta);
        }
    }

    function handleDeleteForceComment(tweetId, commentId, article = null) {
        if (!tweetId || !commentId || !isContextValid()) return;
        try {
            chrome.runtime.sendMessage({
                action: 'X_DELETE_FORCE_COMMENT',
                payload: { tweetId, commentId }
            }, (response) => {
                if (safeHasError() || !response || !response.success) {
                    rollbackFailedPendingComments(tweetId, 'deletes');
                    const errMsg = response && response.error
                        ? `Failed to delete comment: ${response.error}`
                        : 'Failed to delete comment — try reloading the extension';
                    if (window.XLocationUI && typeof window.XLocationUI.showToast === 'function') {
                        window.XLocationUI.showToast(errMsg);
                    }
                    syncFriendsTimelineUI(true);
                    return;
                }
                if (Array.isArray(response.comments)) {
                    updateAllDomCommentSections(tweetId, response.comments, undefined);
                }
                checkedTweetsGeneration++;
                syncFriendsTimelineUI(true);
            });
        } catch (e) {
            rollbackFailedPendingComments(tweetId, 'deletes');
            if (window.XLocationUI && typeof window.XLocationUI.showToast === 'function') {
                window.XLocationUI.showToast('Failed to delete comment — try reloading the extension');
            }
        }
    }

    function handleToggleForceTweet(tweetId, shouldForce, article = null, fallbackMeta = null) {
        if (!tweetId || !isContextValid()) return;

        if (shouldForce) {
            const baseMeta = (fallbackMeta && fallbackMeta.screenName)
                ? fallbackMeta
                : (article ? extractTweetMetadataFromArticle(article, tweetId) : fallbackMeta);
            locallyMarkedSeen.add(tweetId);
            const sendForce = (meta) => {
                try {
                    chrome.runtime.sendMessage({
                        action: 'X_FORCE_TWEET_TO_FRIENDS',
                        payload: { tweetId, meta }
                    }, (response) => {
                        if (safeHasError()) return;
                        if (response && response.success && Array.isArray(response.comments)) {
                            updateAllDomCommentSections(tweetId, response.comments, true, meta);
                        }
                        checkedTweetsGeneration++;
                        syncFriendsTimelineUI(true);
                    });
                } catch (e) {}
            };
            const needsLookup = Boolean(
                article && article.querySelector && article.querySelector('video') &&
                metaHasMissingVideoUrl(baseMeta) &&
                typeof document !== 'undefined' && document.getElementById && document.getElementById('react-root')
            );
            if (needsLookup) {
                enrichMetaWithMainWorldVideoUrls(article, tweetId, baseMeta).then(sendForce).catch(() => sendForce(baseMeta));
            } else {
                sendForce(baseMeta);
            }
        } else {
            try {
                chrome.runtime.sendMessage({
                    action: 'X_UNFORCE_TWEET',
                    payload: { tweetId }
                }, (response) => {
                    if (safeHasError()) return;
                    if (response && response.success && Array.isArray(response.comments)) {
                        updateAllDomCommentSections(tweetId, response.comments, response.comments.length > 0);
                    }
                    checkedTweetsGeneration++;
                    syncFriendsTimelineUI(true);
                });
            } catch (e) {}
        }
    }

    function requestTweetsHydration(tweetIds = [], options = {}) {
        const opts = (options && typeof options === 'object') ? options : {};
        const force = Boolean(opts.force);
        const onComplete = typeof opts.onComplete === 'function' ? opts.onComplete : null;
        if (!isContextValid() || !Array.isArray(tweetIds) || tweetIds.length === 0) {
            if (onComplete) onComplete({}, true);
            return;
        }
        const batch = tweetIds
            .map(id => String(id || '').trim())
            .filter(id => id && !inflightHydrateIds.has(id) && (force || !isHydrationOnCooldown(id)))
            .slice(0, 20);
        if (batch.length === 0) {
            if (onComplete) onComplete({}, false);
            return;
        }

        batch.forEach(id => inflightHydrateIds.add(id));

        const clearUnhydratedAttrForId = (tid) => {
            const cards = document.querySelectorAll(`article.x-friend-tweet-card[data-tweet-id="${tid}"]`);
            cards.forEach(c => c.removeAttribute('data-needs-hydration'));
        };

        try {
            chrome.runtime.sendMessage({
                action: 'X_HYDRATE_TWEETS',
                payload: { tweetIds: batch, force }
            }, (response) => {
                batch.forEach(id => inflightHydrateIds.delete(id));
                if (safeHasError() || !response || !response.success || !response.hydrated) {
                    batch.forEach(id => {
                        markHydrationFailed(id);
                        clearUnhydratedAttrForId(id);
                    });
                    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
                        console.warn('X Observer: Tweet hydration failed for batch', batch, response && response.error);
                    }
                    if (onComplete) onComplete({}, true);
                    return;
                }

                const hydrated = response.hydrated;
                const unavailableIds = new Set();

                batch.forEach(id => {
                    if (!hydrated[id]) {
                        markHydrationFailed(id);
                        clearUnhydratedAttrForId(id);
                    }
                });

                for (const [tid, meta] of Object.entries(hydrated)) {
                    if (meta && meta.isUnavailable) {
                        unavailableIds.add(tid);
                    }
                }

                if (Array.isArray(cachedTimelineData.timelinePosts)) {
                    cachedTimelineData.timelinePosts = cachedTimelineData.timelinePosts
                        .filter(p => p.isForced || !unavailableIds.has(p.tweetId))
                        .map(p => (hydrated[p.tweetId] && !hydrated[p.tweetId].isUnavailable) ? { ...p, meta: hydrated[p.tweetId] } : p);
                }
                if (Array.isArray(cachedTimelineData.unseenForcedPosts)) {
                    cachedTimelineData.unseenForcedPosts = cachedTimelineData.unseenForcedPosts
                        .map(p => (hydrated[p.tweetId] && !hydrated[p.tweetId].isUnavailable) ? { ...p, meta: hydrated[p.tweetId] } : p);
                }

                if (window.XLocationUI && typeof window.XLocationUI.updateHydratedCardsInDOM === 'function') {
                    window.XLocationUI.updateHydratedCardsInDOM(hydrated);
                }
                observeTimelineArticles();
                if (onComplete) onComplete(hydrated, false);
            });
        } catch (err) {
            batch.forEach(id => {
                inflightHydrateIds.delete(id);
                markHydrationFailed(id);
            });
            if (onComplete) onComplete({}, true);
        }
    }

    function findHomeTabList() {
        const tabLists = document.querySelectorAll('[role="tablist"]');
        for (const tl of tabLists) {
            const text = (tl.textContent || '').toLowerCase();
            if (text.includes('for you') || text.includes('following') || tl.getAttribute('data-x-home-tablist') === 'true') {
                return tl;
            }
        }
        return null;
    }

    function findPrimaryTimelineContainer() {
        const primaryCol = document.querySelector('[data-testid="primaryColumn"]');
        if (primaryCol) {
            const section = primaryCol.querySelector('section[role="region"]');
            if (section) return { host: primaryCol, nativeFeed: section };
            return { host: primaryCol, nativeFeed: null };
        }
        const section = document.querySelector('section[role="region"]');
        if (section && section.parentElement) {
            return { host: section.parentElement, nativeFeed: section };
        }
        return { host: null, nativeFeed: null };
    }

    function isHomeTimelinePage(tabList) {
        if (tabList) return true;
        const path = (typeof window !== 'undefined' && window.location && window.location.pathname) || '/';
        return path === '/' || path === '/home' || path.startsWith('/home/');
    }

    function syncFriendsTimelineUI(forceRefresh = false) {
        if (!isFriendsSyncActive || !isContextValid() || !window.XLocationUI) return;

        const tabList = findHomeTabList();
        if (!isHomeTimelinePage(tabList)) {
            if (typeof window.XLocationUI.isFriendsTimelineTabSelected === 'function'
                && window.XLocationUI.isFriendsTimelineTabSelected()
                && typeof window.XLocationUI.setFriendsTimelineTabSelected === 'function') {
                window.XLocationUI.setFriendsTimelineTabSelected(false);
            }
            const timelineRoot = document.getElementById('x-friends-timeline-root');
            if (timelineRoot) {
                timelineRoot.style.display = 'none';
            }
            document.querySelectorAll('.x-native-feed-hidden').forEach(el => {
                el.classList.remove('x-native-feed-hidden');
                el.style.display = '';
            });
            return;
        }

        const { host, nativeFeed } = findPrimaryTimelineContainer();
        if (!tabList && !host && !nativeFeed) return;

        const callbacks = {
            onToggleForce: handleToggleForceTweet,
            onAddForceComment: handleAddForceComment,
            onDeleteForceComment: handleDeleteForceComment,
            onHydrateTweets: requestTweetsHydration,
            onPageAppended: () => {
                observeTimelineArticles();
            },
            onMarkSeen: (tid, meta) => {
                if (!isContextValid()) return;
                recordTweetSeen(tid, null);
                chrome.runtime.sendMessage({
                    action: 'X_MARK_TWEETS_SEEN',
                    payload: { tweetIds: [tid], tweetMetaMap: meta ? { [tid]: meta } : {} }
                }, () => {
                    if (safeHasError()) return;
                    syncFriendsTimelineUI(true);
                });
            },
            onDismissForced: (tid) => {
                if (!isContextValid() || !tid) return;
                const rawIds = Array.isArray(tid) ? tid : [tid];
                const normIds = rawIds.map(id => String(id || '').trim()).filter(Boolean);
                if (normIds.length === 0) return;

                normIds.forEach(normId => {
                    addLocallyMarkedSeen(normId);
                    recordLocalDismissal(normId);
                });

                if (cachedTimelineData && typeof cachedTimelineData === 'object') {
                    if (Array.isArray(cachedTimelineData.unseenForcedPosts)) {
                        cachedTimelineData.unseenForcedPosts = cachedTimelineData.unseenForcedPosts.filter(
                            p => p && !normIds.includes(String(p.tweetId || p))
                        );
                    }
                    if (Array.isArray(cachedTimelineData.timelinePosts)) {
                        cachedTimelineData.timelinePosts.forEach(p => {
                            if (p && normIds.includes(String(p.tweetId))) {
                                p.isDismissed = true;
                                p.isSeenByMe = true;
                                p.hasUnreadFriendComments = false;
                                p.unreadFriendCommentIds = [];
                            }
                        });
                    }
                    cachedTimelineData.unseenForcedCount = Array.isArray(cachedTimelineData.unseenForcedPosts)
                        ? cachedTimelineData.unseenForcedPosts.length
                        : 0;
                }

                if (window.XLocationUI && typeof window.XLocationUI.markCardSeenInDOM === 'function') {
                    normIds.forEach(normId => window.XLocationUI.markCardSeenInDOM(normId));
                }
                const currentTabList = findHomeTabList();
                if (currentTabList && window.XLocationUI && typeof window.XLocationUI.ensureFriendsTimelineTab === 'function') {
                    window.XLocationUI.ensureFriendsTimelineTab(currentTabList, cachedTimelineData, callbacks);
                }

                chrome.runtime.sendMessage({
                    action: 'X_DISMISS_FORCED_TWEET',
                    payload: { tweetId: normIds[0], tweetIds: normIds }
                }, () => {
                    if (safeHasError()) return;
                });
            },
            onSyncNow: (doneCb) => {
                if (!isContextValid()) {
                    if (doneCb) doneCb();
                    return;
                }
                chrome.runtime.sendMessage({
                    action: 'X_FRIENDS_FORCE_SYNC'
                }, () => {
                    if (doneCb) doneCb();
                    if (safeHasError()) return;
                    checkedTweetsGeneration++;
                    syncFriendsTimelineUI(true);
                });
            },
            onSelectFriendsTab: () => {
                syncFriendsTimelineUI(true);
            },
            onSelectNativeTab: () => {
                syncFriendsTimelineUI(true);
                setTimeout(() => {
                    syncFriendsTimelineUI(true);
                }, 150);
            }
        };

        const applyView = (data) => {
            if (data && Array.isArray(data.unseenForcedPosts) && dismissedLocalCommentIdsMap.size > 0) {
                data.unseenForcedPosts = data.unseenForcedPosts.filter(
                    p => p && !isLocallyDismissedPost(p)
                );
            }
            if (tabList && typeof window.XLocationUI.ensureFriendsTimelineTab === 'function') {
                window.XLocationUI.ensureFriendsTimelineTab(tabList, data, callbacks);
            }

            const isFriendsSelected = typeof window.XLocationUI.isFriendsTimelineTabSelected === 'function'
                && window.XLocationUI.isFriendsTimelineTabSelected();

            const timelineRoot = document.getElementById('x-friends-timeline-root');

            if (isFriendsSelected && host) {
                if (nativeFeed) {
                    nativeFeed.classList.add('x-native-feed-hidden');
                    nativeFeed.style.display = '';
                    nativeFeed.querySelectorAll('video').forEach(v => {
                        try {
                            if (!v.paused && typeof v.pause === 'function') v.pause();
                        } catch (e) {}
                    });
                }
                if (typeof window.XLocationUI.renderFriendsTimeline === 'function') {
                    const root = window.XLocationUI.renderFriendsTimeline(host, data, callbacks);
                    if (root) root.style.display = '';
                }
                if (typeof window.XLocationUI.evaluateVideoAutoplay === 'function') {
                    window.XLocationUI.evaluateVideoAutoplay();
                }
            } else {
                if (timelineRoot) {
                    timelineRoot.style.display = 'none';
                }
                if (nativeFeed) {
                    const wasHidden = nativeFeed.classList.contains('x-native-feed-hidden') || nativeFeed.style.display === 'none';
                    nativeFeed.classList.remove('x-native-feed-hidden');
                    nativeFeed.style.display = '';
                    if (typeof window.XLocationUI.renderForcedPostsInHomeFeed === 'function') {
                        window.XLocationUI.renderForcedPostsInHomeFeed(nativeFeed, data.unseenForcedPosts || [], callbacks);
                    }
                    if (wasHidden && typeof window.dispatchEvent === 'function' && typeof Event !== 'undefined') {
                        window.dispatchEvent(new Event('resize'));
                        requestAnimationFrame(() => {
                            window.dispatchEvent(new Event('resize'));
                        });
                    }
                }
            }

            observeTimelineArticles();
        };

        applyView(cachedTimelineData);

        const now = Date.now();
        if (!forceRefresh && hasLoadedTimelineOnce && (now - lastTimelineFetchMs) < 6000) {
            return;
        }
        lastTimelineFetchMs = now;

        try {
            chrome.runtime.sendMessage({
                action: 'X_GET_FRIENDS_TIMELINE'
            }, (response) => {
                if (safeHasError() || !response || !response.success) return;
                hasLoadedTimelineOnce = true;
                cachedTimelineData = response;
                applyView(response);
            });
        } catch (err) {}
    }

    const MAX_COLLAPSES_PER_SCROLL_WINDOW = 6;
    const SCROLL_WINDOW_RESET_PX = 250;
    const COLLAPSE_WINDOW_RESET_MS = 600;
    const COLLAPSE_MAX_VIEWPORT_TOP_RATIO = 1.1;
    const MAX_IN_VIEWPORT_DEFER_RETRIES = 10;
    let lastCollapseWindowScrollY = 0;
    let lastCollapseWindowTime = 0;
    let collapsesInScrollWindow = 0;
    let isUserActivelyScrolling = false;
    let scrollIdleCollapseTimer = null;
    let deferredFlushTimer = null;
    const pendingDeferredArticles = new Set();
    const collapseObservedArticles = new WeakSet();
    let collapseIntersectionObserver = null;

    function parseCellTranslateY(cell) {
        if (!cell || !cell.style) return null;
        const transformStr = cell.style.transform || '';
        if (!transformStr) return null;
        const match = transformStr.match(/translateY\(\s*([+-]?\d+(?:\.\d+)?)px\s*\)/);
        if (match && match[1] !== undefined) {
            const val = parseFloat(match[1]);
            return Number.isFinite(val) ? val : null;
        }
        return null;
    }

    function isAboveViewportCollapseCutoff(rect, viewportHeight) {
        if (rect.bottom <= 0) return true;
        const height = rect.height > 0 ? rect.height : Math.max(0, rect.bottom - rect.top);
        const maxScrolledPastTop = Math.max(40, Math.min(height * 0.5, viewportHeight * 0.6));
        return rect.top < -maxScrolledPastTop;
    }

    function isZeroHeightSiblingCell(prev) {
        if (!prev) return false;
        if (prev.style && (prev.style.height === '0px' || prev.style.display === 'none')) {
            return true;
        }
        if (prev.firstElementChild && prev.firstElementChild.style && prev.firstElementChild.style.height === '0px') {
            return true;
        }
        if (typeof prev.getBoundingClientRect === 'function') {
            const pRect = prev.getBoundingClientRect();
            if (pRect) {
                if (pRect.width > 0 && pRect.height <= 1) {
                    return true;
                }
                if (pRect.width === 0 && pRect.height === 0 && typeof getComputedStyle === 'function') {
                    try {
                        if (getComputedStyle(prev).display === 'none') {
                            return true;
                        }
                    } catch (e) {}
                }
            }
        }
        return false;
    }

    function isElementReadyForViewportCollapse(el) {
        if (!el || typeof el.getBoundingClientRect !== 'function') return true;
        if (isUserActivelyScrolling) return false;
        const rect = el.getBoundingClientRect();
        if (!rect) return true;
        // JSDOM / unit-test environments return all 0s for getBoundingClientRect unless mocked
        if (rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.bottom === 0) {
            return true;
        }
        if (rect.height <= 0) {
            return false;
        }

        const viewportHeight = (typeof window !== 'undefined' && window.innerHeight) ||
            (typeof document !== 'undefined' && document.documentElement && document.documentElement.clientHeight) ||
            800;

        // 1. Never collapse elements scrolled mostly/fully above the viewport (prevents upward scroll jumps)
        // or elements deep in X's bottom overscan buffer (prevents shrinking offscreen overscan cells).
        if (isAboveViewportCollapseCutoff(rect, viewportHeight) || rect.top >= viewportHeight * COLLAPSE_MAX_VIEWPORT_TOP_RATIO) {
            return false;
        }

        // 2. If inside X's virtualized cellInnerDiv, verify X's VirtualScroller has finished its initial
        // measurement pass without triggering synchronous getBoundingClientRect() loops on siblings.
        const cell = el.closest ? el.closest('[data-testid="cellInnerDiv"]') : null;
        if (cell) {
            if (cell.style && cell.style.opacity === '0') {
                return false;
            }
            const prev = cell.previousElementSibling;
            if (prev && prev.getAttribute && prev.getAttribute('data-testid') === 'cellInnerDiv') {
                if (!isZeroHeightSiblingCell(prev)) {
                    const cellY = parseCellTranslateY(cell);
                    const prevY = parseCellTranslateY(prev);
                    if (cellY !== null && prevY !== null) {
                        if (Math.abs(cellY - prevY) <= 1) {
                            return false;
                        }
                    } else if (typeof prev.getBoundingClientRect === 'function') {
                        const pRect = prev.getBoundingClientRect();
                        if (pRect && pRect.height > 1 && Math.abs(rect.top - pRect.top) <= 1) {
                            return false;
                        }
                    }
                }
            }
        }

        // 3. Cap total height collapses per scroll/time window so collapsing cells in a stationary feed
        // cannot domino-cascade through an entire batch synchronously.
        maybeResetCollapseWindow();
        if (collapsesInScrollWindow >= MAX_COLLAPSES_PER_SCROLL_WINDOW) {
            return false;
        }

        return true;
    }

    function maybeResetCollapseWindow() {
        const currentScrollY = (typeof window !== 'undefined' && (window.scrollY || window.pageYOffset || 0)) || 0;
        const now = Date.now();
        if (
            Math.abs(currentScrollY - lastCollapseWindowScrollY) >= SCROLL_WINDOW_RESET_PX ||
            (lastCollapseWindowTime > 0 && (now - lastCollapseWindowTime) >= COLLAPSE_WINDOW_RESET_MS)
        ) {
            lastCollapseWindowScrollY = currentScrollY;
            lastCollapseWindowTime = now;
            collapsesInScrollWindow = 0;
        } else if (lastCollapseWindowTime === 0) {
            lastCollapseWindowTime = now;
        }
    }

    function isElementInCollapseViewportRange(el) {
        if (!el || typeof el.getBoundingClientRect !== 'function') return false;
        const rect = el.getBoundingClientRect();
        if (!rect || rect.height <= 0) return false;
        const viewportHeight = (typeof window !== 'undefined' && window.innerHeight) ||
            (typeof document !== 'undefined' && document.documentElement && document.documentElement.clientHeight) ||
            800;
        return !isAboveViewportCollapseCutoff(rect, viewportHeight) && rect.top < viewportHeight * COLLAPSE_MAX_VIEWPORT_TOP_RATIO;
    }

    function recordViewportCollapse(el) {
        if (!el || typeof el.getBoundingClientRect !== 'function') return;
        const rect = el.getBoundingClientRect();
        if (!rect || (rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.bottom === 0)) {
            return;
        }
        maybeResetCollapseWindow();
        collapsesInScrollWindow++;
    }

    function unobserveDeferredCollapseArticle(article) {
        if (!article || !collapseIntersectionObserver) return;
        if (collapseObservedArticles.has(article)) {
            collapseObservedArticles.delete(article);
            try {
                collapseIntersectionObserver.unobserve(article);
            } catch (e) {}
        }
    }

    function flushDeferredViewportCollapses() {
        if (!isContextValid() || pendingDeferredArticles.size === 0) return;
        const shouldHideAds = !cachedSettings || (
            cachedSettings.isGlobalMasterSwitchEnabled !== false &&
            cachedSettings.isXModuleEnabled !== false &&
            cachedSettings.isXHideAdsEnabled !== false
        );
        const isLocEnabled = !cachedSettings || (
            cachedSettings.isGlobalMasterSwitchEnabled !== false &&
            cachedSettings.isXModuleEnabled !== false &&
            cachedSettings.isXLocationEnabled !== false
        );

        for (const article of Array.from(pendingDeferredArticles)) {
            if (!article || !article.isConnected) {
                pendingDeferredArticles.delete(article);
                unobserveDeferredCollapseArticle(article);
                continue;
            }

            if (article._xDeferredAdCollapse) {
                if (!shouldHideAds) {
                    delete article._xDeferredAdCollapse;
                } else if (isElementReadyForViewportCollapse(article)) {
                    delete article._xDeferredAdCollapse;
                    recordViewportCollapse(article);
                    if (window.XLocationUI && typeof window.XLocationUI.collapseAdTweet === 'function') {
                        window.XLocationUI.collapseAdTweet(article);
                    } else {
                        article.style.setProperty('max-height', '0px', 'important');
                        article.style.setProperty('min-height', '0px', 'important');
                        article.style.setProperty('height', '0px', 'important');
                        article.style.setProperty('overflow', 'hidden', 'important');
                        article.style.setProperty('opacity', '0', 'important');
                        article.style.setProperty('pointer-events', 'none', 'important');
                        article._xAdCollapsed = true;
                    }
                }
            }

            if (article._xDeferredFilter) {
                if (!isLocEnabled) {
                    delete article._xDeferredFilter;
                } else if (isElementReadyForViewportCollapse(article)) {
                    const deferred = article._xDeferredFilter;
                    delete article._xDeferredFilter;
                    recordViewportCollapse(article);
                    if (window.XLocationUI && typeof window.XLocationUI.filterTweet === 'function') {
                        window.XLocationUI.filterTweet(article, deferred);
                    } else {
                        article.style.display = 'none';
                    }
                }
            }

            if (article._xHasDeferredChildFilter && article.querySelectorAll) {
                const innerTargets = article.querySelectorAll('[data-x-filter-target="true"]');
                let stillHasChildDeferred = false;
                innerTargets.forEach(inner => {
                    if (!inner._xDeferredFilter) return;
                    if (!isLocEnabled) {
                        delete inner._xDeferredFilter;
                        return;
                    }
                    if (isElementReadyForViewportCollapse(inner)) {
                        const deferred = inner._xDeferredFilter;
                        delete inner._xDeferredFilter;
                        recordViewportCollapse(inner);
                        if (window.XLocationUI && typeof window.XLocationUI.filterTweet === 'function') {
                            window.XLocationUI.filterTweet(inner, deferred);
                        } else {
                            inner.style.display = 'none';
                        }
                    } else {
                        stillHasChildDeferred = true;
                    }
                });
                if (!stillHasChildDeferred) {
                    delete article._xHasDeferredChildFilter;
                }
            }

            if (!article._xDeferredAdCollapse && !article._xDeferredFilter && !article._xHasDeferredChildFilter) {
                delete article._xDeferredRetryCount;
                pendingDeferredArticles.delete(article);
                unobserveDeferredCollapseArticle(article);
            } else if (!isUserActivelyScrolling && isElementInCollapseViewportRange(article)) {
                const retries = article._xDeferredRetryCount || 0;
                if (retries < MAX_IN_VIEWPORT_DEFER_RETRIES) {
                    article._xDeferredRetryCount = retries + 1;
                    scheduleDeferredViewportFlush(200);
                }
            }
        }
    }

    function scheduleDeferredViewportFlush(delayMs = 50) {
        if (deferredFlushTimer || pendingDeferredArticles.size === 0) return;
        deferredFlushTimer = setTimeout(() => {
            deferredFlushTimer = null;
            flushDeferredViewportCollapses();
        }, delayMs);
    }

    function ensureCollapseIntersectionObserver() {
        if (collapseIntersectionObserver || typeof IntersectionObserver === 'undefined') return;
        collapseIntersectionObserver = new IntersectionObserver((entries) => {
            if (!isContextValid()) return;
            let shouldFlush = false;
            for (const entry of entries) {
                const article = entry.target;
                if (
                    entry.isIntersecting &&
                    article &&
                    (article._xDeferredAdCollapse || article._xDeferredFilter || article._xHasDeferredChildFilter)
                ) {
                    pendingDeferredArticles.add(article);
                    shouldFlush = true;
                }
            }
            if (shouldFlush) {
                flushDeferredViewportCollapses();
            }
        }, {
            rootMargin: '0px 0px -25% 0px',
            threshold: 0
        });
    }

    function registerDeferredArticle(article) {
        if (!article) return;
        pendingDeferredArticles.add(article);
        ensureCollapseIntersectionObserver();
        if (collapseIntersectionObserver && !collapseObservedArticles.has(article)) {
            collapseObservedArticles.add(article);
            try {
                collapseIntersectionObserver.observe(article);
            } catch (e) {}
        }
        const cell = article.closest ? article.closest('[data-testid="cellInnerDiv"]') : null;
        if ((cell && cell.style && cell.style.opacity === '0') || (!isUserActivelyScrolling && isElementInCollapseViewportRange(article))) {
            scheduleDeferredViewportFlush();
        }
    }

    function ensureIntersectionObserver() {
        if (tweetIntersectionObserver || typeof IntersectionObserver === 'undefined') return;

        tweetIntersectionObserver = new IntersectionObserver((entries) => {
            if (!isContextValid()) return;

            for (const entry of entries) {
                const article = entry.target;
                if (entry.isIntersecting) {
                    if (article._xDeferredAdCollapse || article._xDeferredFilter || article._xHasDeferredChildFilter) {
                        pendingDeferredArticles.add(article);
                        flushDeferredViewportCollapses();
                    }
                }

                if (!isFriendsSyncActive) continue;
                const tweetId = article.dataset?.xTweetId || extractTweetIdFromArticle(article);
                if (!tweetId) continue;

                const isCustomCard = Boolean(article.classList && article.classList.contains('x-friend-tweet-card'));
                const isSkeletonCard = Boolean(article.querySelector && article.querySelector('.x-friend-card-skeleton'));

                if (entry.isIntersecting && entry.intersectionRatio >= VISIBILITY_THRESHOLD) {
                    if (isSkeletonCard) continue;
                    const needsSessionViewMark = isCustomCard && article.dataset?.xViewedInSession !== 'true';
                    if ((!locallyMarkedSeen.has(tweetId) || needsSessionViewMark) && !dwellTimers.has(tweetId)) {
                        const timerId = setTimeout(() => {
                            dwellTimers.delete(tweetId);
                            recordTweetSeen(tweetId, article);
                        }, DWELL_TIME_MS);
                        dwellTimers.set(tweetId, timerId);
                    }
                } else {
                    const existingTimer = dwellTimers.get(tweetId);
                    if (existingTimer) {
                        clearTimeout(existingTimer);
                        dwellTimers.delete(tweetId);
                    }
                }
            }
        }, {
            threshold: [0, VISIBILITY_THRESHOLD]
        });
    }

    function extractCanonicalArticleStatusKey(article) {
        if (!article) return '';
        let statusLink = null;
        if (typeof article.querySelectorAll === 'function') {
            const timeEl = typeof article.querySelector === 'function' ? article.querySelector('time') : null;
            if (timeEl && typeof timeEl.closest === 'function') {
                const timeLink = timeEl.closest('a[href*="/status/"]');
                if (timeLink) {
                    statusLink = timeLink;
                }
            }
            if (!statusLink) {
                const links = article.querySelectorAll('a[href*="/status/"]');
                if (links && links.length > 0) {
                    statusLink = links[0];
                }
            }
        } else if (typeof article.querySelector === 'function') {
            statusLink = article.querySelector('a[href*="/status/"]');
        }
        const rawHref = statusLink && typeof statusLink.getAttribute === 'function'
            ? (statusLink.getAttribute('href') || '')
            : '';
        if (!rawHref) return '';
        return rawHref
            .replace(/^https?:\/\/[^/]+/i, '')
            .replace(/(\/status\/[^/?#]+).*$/, '$1');
    }

    function resetRecycledArticleIfNeeded(article) {
        if (!article) return;
        const currentHref = extractCanonicalArticleStatusKey(article);
        if (currentHref && article._xLastAdCheckHref !== undefined && article._xLastAdCheckHref !== currentHref) {
            delete article._xIsAdChecked;
            delete article._xWrapperRestoreChecked;
            delete article._xSeenCheckGen;
            delete article._xPrimaryLocationData;
            delete article._xHeaderElem;
            delete article._xDeferredAdCollapse;
            delete article._xDeferredFilter;
            delete article._xHasDeferredChildFilter;
            pendingDeferredArticles.delete(article);
            unobserveDeferredCollapseArticle(article);
            if (typeof article.querySelectorAll === 'function') {
                const userHeaders = article.querySelectorAll('[data-testid="User-Name"], [data-testid="UserName"]');
                for (let i = 0; i < userHeaders.length; i++) {
                    const uh = userHeaders[i];
                    processedElements.delete(uh);
                    inflightElements.delete(uh);
                    delete uh._xProcessedScreenName;
                    delete uh._xLastProcessedText;
                    delete uh._xInflightText;
                }
            }
            if (article.dataset) {
                delete article.dataset.xTweetId;
                delete article.dataset.xFilterRevealed;
            }
            if (typeof article.querySelectorAll === 'function') {
                const staleComments = article.querySelectorAll('.x-force-comments-section');
                staleComments.forEach(sec => {
                    if (sec.parentNode) sec.parentNode.removeChild(sec);
                });
            }
            if (article._xAdCollapsed || article._xSavedInlineStyle !== undefined) {
                if (window.XLocationUI && typeof window.XLocationUI.restoreAdTweet === 'function') {
                    window.XLocationUI.restoreAdTweet(article);
                } else {
                    article.style.removeProperty('max-height');
                    article.style.removeProperty('min-height');
                    article.style.removeProperty('height');
                    article.style.removeProperty('overflow');
                    article.style.removeProperty('opacity');
                    article.style.removeProperty('pointer-events');
                    try {
                        article.inert = false;
                        if (typeof article.removeAttribute === 'function') {
                            article.removeAttribute('inert');
                        }
                    } catch (e) {}
                    article._xAdCollapsed = false;
                }
            }
            if (
                (article.classList && article.classList.contains('x-tweet-blocked')) ||
                article._xFilteredPlaceholder
            ) {
                if (window.XLocationUI && typeof window.XLocationUI.unfilterTweet === 'function') {
                    window.XLocationUI.unfilterTweet(article);
                } else {
                    article.style.display = '';
                    article.classList?.remove('x-tweet-blocked');
                    try {
                        article.inert = false;
                        if (typeof article.removeAttribute === 'function') {
                            article.removeAttribute('inert');
                        }
                    } catch (e) {}
                }
            }
        }
        if (currentHref) {
            article._xLastAdCheckHref = currentHref;
        }
    }

    function checkIsAdTweet(article) {
        if (!article) return false;
        resetRecycledArticleIfNeeded(article);
        if (typeof article._xIsAdChecked === 'boolean') {
            return article._xIsAdChecked;
        }
        let isAd = false;
        if (window.XLocationUI && typeof window.XLocationUI.isAdTweet === 'function') {
            isAd = window.XLocationUI.isAdTweet(article);
        } else if (article.querySelectorAll) {
            const caretBtns = article.querySelectorAll('[data-testid="caret"]');
            for (const caretBtn of caretBtns) {
                const roleLink = caretBtn.closest ? caretBtn.closest('[role="link"]') : null;
                if (roleLink && article.contains(roleLink) && roleLink !== article) continue;
                let curr = caretBtn.parentElement;
                let cluster = null;
                let depth = 0;
                while (curr && curr !== article && depth < 6) {
                    if (curr.querySelector && curr.querySelector('[data-testid="User-Name"], [data-testid="UserName"], [data-testid="tweetText"]')) {
                        break;
                    }
                    cluster = curr;
                    curr = curr.parentElement;
                    depth++;
                }
                const searchRoot = cluster || caretBtn.parentElement;
                if (searchRoot && searchRoot.querySelectorAll) {
                    const spans = searchRoot.querySelectorAll('span');
                    for (const span of spans) {
                        if (span.closest && span.closest('button, a, time, [data-testid="User-Name"], [data-testid="UserName"], [data-testid="tweetText"], .x-location-inline-badge')) {
                            continue;
                        }
                        const txt = (span.textContent || '').trim();
                        if (txt === 'Ad' || txt === 'Promoted') {
                            isAd = true;
                            break;
                        }
                    }
                }
                if (isAd) break;
            }
        }
        if (isAd || (article.querySelector && article.querySelector('[data-testid="caret"], [data-testid="User-Name"], [data-testid="UserName"]'))) {
            article._xIsAdChecked = isAd;
        }
        return isAd;
    }

    function applyAdStealthState(article, shouldHide) {
        if (!article) return false;
        const isAd = checkIsAdTweet(article);
        if (isAd && shouldHide) {
            if (article._xAdCollapsed && article.style && article.style.height === '0px') {
                return true;
            }
            if (!isElementReadyForViewportCollapse(article)) {
                const mediaNodes = article.querySelectorAll ? article.querySelectorAll('video, audio') : [];
                mediaNodes.forEach(media => {
                    try {
                        if (typeof media.pause === 'function') media.pause();
                    } catch (e) {}
                });
                article._xDeferredAdCollapse = true;
                registerDeferredArticle(article);
                return true;
            }
            delete article._xDeferredAdCollapse;
            pendingDeferredArticles.delete(article);
            recordViewportCollapse(article);
            if (window.XLocationUI && typeof window.XLocationUI.collapseAdTweet === 'function') {
                window.XLocationUI.collapseAdTweet(article);
            } else {
                article.style.setProperty('max-height', '0px', 'important');
                article.style.setProperty('min-height', '0px', 'important');
                article.style.setProperty('height', '0px', 'important');
                article.style.setProperty('overflow', 'hidden', 'important');
                article.style.setProperty('opacity', '0', 'important');
                article.style.setProperty('pointer-events', 'none', 'important');
                try {
                    article.inert = true;
                    if (typeof article.setAttribute === 'function') {
                        article.setAttribute('inert', '');
                    }
                } catch (e) {}
                article._xAdCollapsed = true;
            }
            return true;
        }
        delete article._xDeferredAdCollapse;
        if (window.XLocationUI && typeof window.XLocationUI.restoreAdTweet === 'function') {
            window.XLocationUI.restoreAdTweet(article);
        } else if (article._xAdCollapsed) {
            article.style.removeProperty('max-height');
            article.style.removeProperty('min-height');
            article.style.removeProperty('height');
            article.style.removeProperty('overflow');
            article.style.removeProperty('opacity');
            article.style.removeProperty('pointer-events');
            try {
                article.inert = false;
                if (typeof article.removeAttribute === 'function') {
                    article.removeAttribute('inert');
                }
            } catch (e) {}
            article._xAdCollapsed = false;
        }
        return isAd;
    }

    function scanTweetsForFriendsSync(forceRecheck = false, prequeriedArticles = null) {
        if (!isFriendsSyncActive || !isContextValid()) return;

        if (forceRecheck) {
            checkedTweetsGeneration++;
        }

        ensureIntersectionObserver();
        const nowMs = Date.now();
        const homeTabList = findHomeTabList();
        const onHomePage = isHomeTimelinePage(homeTabList);
        const needsForcedFeedCheck = onHomePage &&
            (nowMs - lastForcedFeedCheckMs) >= 1500 &&
            cachedTimelineData &&
            Array.isArray(cachedTimelineData.unseenForcedPosts) &&
            cachedTimelineData.unseenForcedPosts.some(p => p && !p.isDismissed && !isLocallyDismissedPost(p)) &&
            !document.getElementById('x-forced-home-feed') &&
            ((typeof window !== 'undefined' && (window.scrollY || window.pageYOffset || 0)) || 0) <= 80;
        if (needsForcedFeedCheck) {
            lastForcedFeedCheckMs = nowMs;
        }
        const needsTimelineSync = forceRecheck ||
            !hasLoadedTimelineOnce ||
            (nowMs - lastTimelineFetchMs) >= 6000 ||
            (onHomePage && Boolean(homeTabList) && !document.querySelector('[data-testid="x-friends-tab"]')) ||
            needsForcedFeedCheck;
        if (needsTimelineSync) {
            syncFriendsTimelineUI(forceRecheck);
        }

        const articles = prequeriedArticles || document.querySelectorAll('article[data-testid="tweet"]');
        if (articles.length === 0) return;

        const tweetMap = new Map(); // tweetId -> Array<{ article, headerElem, screenName }>

        articles.forEach(article => {
            if (article._xAdCollapsed || checkIsAdTweet(article)) return;
            const tweetId = article.dataset?.xTweetId || extractTweetIdFromArticle(article);
            if (!tweetId) return;
            if (article.dataset && article.dataset.xTweetId !== tweetId) {
                article.dataset.xTweetId = tweetId;
            }

            if (tweetIntersectionObserver && !observedTweets.has(article)) {
                observedTweets.add(article);
                tweetIntersectionObserver.observe(article);
            }

            if (window.XLocationUI && typeof window.XLocationUI.renderForceTweetButton === 'function') {
                if (!article.querySelector('.x-force-friend-btn')) {
                    window.XLocationUI.renderForceTweetButton(article, tweetId, {
                        onAddComment: handleAddForceComment,
                        onDeleteComment: handleDeleteForceComment
                    }, handleToggleForceTweet);
                }
            }

            if (!forceRecheck && article._xSeenCheckGen === checkedTweetsGeneration) {
                return;
            }
            article._xSeenCheckGen = checkedTweetsGeneration;

            const headerElem = article.querySelector('[data-testid="User-Name"], [data-testid="UserName"]');
            const screenName = headerElem ? extractScreenNameFromUserCell(headerElem) : null;
            const list = tweetMap.get(tweetId) || [];
            list.push({ article, headerElem, screenName });
            tweetMap.set(tweetId, list);
        });

        const tweetIds = Array.from(tweetMap.keys());
        if (tweetIds.length === 0) return;

        try {
            chrome.runtime.sendMessage({
                action: 'X_CHECK_TWEETS_SEEN',
                payload: { tweetIds }
            }, (response) => {
                if (safeHasError() || !response || !response.success) return;

                const seenMap = response.seenMap || {};
                const forcedMap = response.forcedMap || {};
                const myForcedSet = new Set(Array.isArray(response.myForcedIds) ? response.myForcedIds : []);
                const commentsMap = response.commentsMap || {};

                for (const [tweetId, targets] of tweetMap.entries()) {
                    const seenByFriends = seenMap[tweetId] || [];
                    const forcedByFriends = forcedMap[tweetId] || [];
                    const forcedByMe = myForcedSet.has(tweetId);
                    const comments = Array.isArray(commentsMap[tweetId]) ? commentsMap[tweetId] : [];

                    for (const { article, headerElem, screenName } of targets) {
                        if (headerElem && (seenByFriends.length > 0 || forcedByFriends.length > 0)) {
                            if (window.XLocationUI && typeof window.XLocationUI.renderFriendSeenBadge === 'function') {
                                window.XLocationUI.renderFriendSeenBadge(headerElem, screenName, seenByFriends, forcedByFriends);
                            }
                        }
                        if (article && window.XLocationUI && typeof window.XLocationUI.renderForceTweetButton === 'function') {
                            window.XLocationUI.renderForceTweetButton(article, tweetId, {
                                forcedByMe,
                                forcedByFriends,
                                comments,
                                onAddComment: handleAddForceComment,
                                onDeleteComment: handleDeleteForceComment
                            }, handleToggleForceTweet);
                        }
                    }
                }
            });
        } catch (err) {
            // Ignore invalidated context errors
        }
    }

    const NAME_FLAG_EMOJIS = {
        // Pride, Identity & Special Flags
        'transgender flag': ['🏳️‍⚧️', '⚧️', '⚧'],
        'transgender symbol': ['⚧️', '⚧'],
        'rainbow / pride flag': ['🏳️‍🌈'],
        'rainbow': ['🌈'],
        'pirate flag': ['🏴‍☠️'],
        'red flag': ['🚩'],
        'black flag': ['🏴'],
        'white flag': ['🏳️'],
        'checkered flag': ['🏁'],
        'crossed flags': ['🎌'],
        'european union': ['🇪🇺'],
        'united nations': ['🇺🇳'],
        // Common Display-Name Symbols
        'watermelon': ['🍉'],
        'hammer & sickle': ['☭'],
        'rose': ['🌹'],
        'sunflower': ['🌻'],
        'syringe': ['💉'],
        'face mask': ['😷'],
        'blue heart': ['💙'],
        'raised fist': ['✊', '✊🏻', '✊🏼', '✊🏽', '✊🏾', '✊🏿'],
        'peace symbol': ['☮️', '☮'],
        'star of david': ['✡️', '✡'],
        'star & crescent': ['☪️', '☪'],
        'latin cross': ['✝️', '✝'],
        'orthodox cross': ['☦️', '☦'],
        // Countries & Territories
        'afghanistan': ['🇦🇫'], 'albania': ['🇦🇱'], 'algeria': ['🇩🇿'], 'andorra': ['🇦🇩'], 'angola': ['🇦🇴'],
        'argentina': ['🇦🇷'], 'armenia': ['🇦🇲'], 'australia': ['🇦🇺'], 'austria': ['🇦🇹'], 'azerbaijan': ['🇦🇿'],
        'bahamas': ['🇧🇸'], 'bahrain': ['🇧🇭'], 'bangladesh': ['🇧🇩'], 'barbados': ['🇧🇧'], 'belarus': ['🇧🇾'],
        'belgium': ['🇧🇪'], 'belize': ['🇧🇿'], 'benin': ['🇧🇯'], 'bhutan': ['🇧🇹'], 'bolivia': ['🇧🇴'],
        'bosnia and herzegovina': ['🇧🇦'], 'botswana': ['🇧🇼'], 'brazil': ['🇧🇷'], 'brunei': ['🇧🇳'],
        'bulgaria': ['🇧🇬'], 'burkina faso': ['🇧🇫'], 'burundi': ['🇧🇮'], 'cambodia': ['🇰🇭'], 'cameroon': ['🇨🇲'],
        'canada': ['🇨🇦'], 'chile': ['🇨🇱'], 'china': ['🇨🇳'], 'colombia': ['🇨🇴'], 'costa rica': ['🇨🇷'],
        'croatia': ['🇭🇷'], 'cuba': ['🇨🇺'], 'cyprus': ['🇨🇾'], 'czech republic': ['🇨🇿'], 'czechia': ['🇨🇿'],
        'denmark': ['🇩🇰'], 'dominican republic': ['🇩🇴'], 'ecuador': ['🇪🇨'], 'egypt': ['🇪🇬'], 'el salvador': ['🇸🇻'],
        'england': ['🏴󠁧󠁢󠁥󠁮󠁧󠁿'], 'estonia': ['🇪🇪'], 'ethiopia': ['🇪🇹'], 'finland': ['🇫🇮'], 'france': ['🇫🇷'],
        'georgia': ['🇬🇪'], 'germany': ['🇩🇪'], 'ghana': ['🇬🇭'], 'greece': ['🇬🇷'], 'guatemala': ['🇬🇹'],
        'haiti': ['🇭🇹'], 'honduras': ['🇭🇳'], 'hong kong': ['🇭🇰'], 'hungary': ['🇭🇺'], 'iceland': ['🇮🇸'],
        'india': ['🇮🇳'], 'indonesia': ['🇮🇩'], 'iran': ['🇮🇷'], 'iraq': ['🇮🇶'], 'ireland': ['🇮🇪'],
        'israel': ['🇮🇱'], 'italy': ['🇮🇹'], 'jamaica': ['🇯🇲'], 'japan': ['🇯🇵'], 'jordan': ['🇯🇴'],
        'kazakhstan': ['🇰🇿'], 'kenya': ['🇰🇪'], 'kosovo': ['🇽🇰'], 'kuwait': ['🇰🇼'], 'latvia': ['🇱🇻'],
        'lebanon': ['🇱🇧'], 'lithuania': ['🇱🇹'], 'luxembourg': ['🇱🇺'], 'malaysia': ['🇲🇾'], 'maldives': ['🇲🇻'],
        'malta': ['🇲🇹'], 'mexico': ['🇲🇽'], 'moldova': ['🇲🇩'], 'monaco': ['🇲🇨'], 'mongolia': ['🇲🇳'],
        'montenegro': ['🇲🇪'], 'morocco': ['🇲🇦'], 'nepal': ['🇳🇵'], 'netherlands': ['🇳🇱'], 'new zealand': ['🇳🇿'],
        'nicaragua': ['🇳🇮'], 'nigeria': ['🇳🇬'], 'north korea': ['🇰🇵'], 'norway': ['🇳🇴'], 'oman': ['🇴🇲'],
        'pakistan': ['🇵🇰'], 'palestine': ['🇵🇸'], 'panama': ['🇵🇦'], 'paraguay': ['🇵🇾'], 'peru': ['🇵🇪'],
        'philippines': ['🇵🇭'], 'poland': ['🇵🇱'], 'portugal': ['🇵🇹'], 'puerto rico': ['🇵🇷'], 'qatar': ['🇶🇦'],
        'romania': ['🇷🇴'], 'russia': ['🇷🇺'], 'saudi arabia': ['🇸🇦'], 'scotland': ['🏴󠁧󠁢󠁳󠁣󠁴󠁿'], 'senegal': ['🇸🇳'],
        'serbia': ['🇷🇸'], 'singapore': ['🇸🇬'], 'slovakia': ['🇸🇰'], 'slovenia': ['🇸🇮'], 'south africa': ['🇿🇦'],
        'south korea': ['🇰🇷'], 'spain': ['🇪🇸'], 'sri lanka': ['🇱🇰'], 'sudan': ['🇸🇩'], 'sweden': ['🇸🇪'],
        'switzerland': ['🇨🇭'], 'syria': ['🇸🇾'], 'taiwan': ['🇹🇼'], 'thailand': ['🇹🇭'], 'tunisia': ['🇹🇳'],
        'turkey': ['🇹🇷'], 'türkiye': ['🇹🇷'], 'uganda': ['🇺🇬'], 'ukraine': ['🇺🇦'],
        'united arab emirates': ['🇦🇪'], 'uae': ['🇦🇪'], 'united kingdom': ['🇬🇧'], 'uk': ['🇬🇧'],
        'united states': ['🇺🇸'], 'usa': ['🇺🇸'], 'uruguay': ['🇺🇾'], 'uzbekistan': ['🇺🇿'],
        'venezuela': ['🇻🇪'], 'vietnam': ['🇻🇳'], 'wales': ['🏴󠁧󠁢󠁷󠁬󠁳󠁿'], 'yemen': ['🇾🇪'], 'zimbabwe': ['🇿🇼']
    };

    function stripVariationSelectors(str) {
        return (str || '').replace(/[\uFE0E\uFE0F]/g, '');
    }

    function extractDisplayNameContent(userCell, userData = null) {
        const parts = [];
        if (userData && userData.meta && typeof userData.meta.name === 'string') {
            parts.push(userData.meta.name);
        }
        if (userData && typeof userData.displayName === 'string') {
            parts.push(userData.displayName);
        }
        if (userCell) {
            if (userCell.querySelectorAll) {
                const imgs = userCell.querySelectorAll('img[alt]');
                for (const img of imgs) {
                    if (img.closest && img.closest('.x-location-inline-badge')) continue;
                    const alt = img.getAttribute('alt');
                    if (alt) parts.push(alt);
                }
            }
            if (typeof userCell.textContent === 'string') {
                parts.push(userCell.textContent);
            }
        }
        return parts.join(' ');
    }

    function findMatchedNameFlagRule(displayNameStr, settings) {
        if (!displayNameStr || !settings) return null;
        const blockedNameFlags = Array.isArray(settings.blockedNameFlags) ? settings.blockedNameFlags : [];
        if (blockedNameFlags.length === 0) return null;

        const normDisplay = stripVariationSelectors(displayNameStr);
        // For standalone white/black flag checks, strip composite ZWJ flags first
        const normDisplayWithoutComposite = normDisplay
            .replace(/\u{1F3F3}\u200D\u{26A7}/gu, '')
            .replace(/\u{1F3F3}\u200D\u{1F308}/gu, '')
            .replace(/\u{1F3F4}\u200D\u{2620}/gu, '');

        for (const item of blockedNameFlags) {
            if (!item) continue;
            const rawRule = item.trim();
            const ruleLower = rawRule.toLowerCase();
            if (!ruleLower) continue;

            const mappedEmojis = NAME_FLAG_EMOJIS[ruleLower];
            if (mappedEmojis && mappedEmojis.length > 0) {
                const haystack = (ruleLower === 'white flag' || ruleLower === 'black flag')
                    ? normDisplayWithoutComposite
                    : normDisplay;
                for (const emoji of mappedEmojis) {
                    const normEmoji = stripVariationSelectors(emoji);
                    if (normEmoji && haystack.includes(normEmoji)) {
                        return `Name Flag: ${mappedEmojis[0]} ${rawRule}`;
                    }
                }
            } else {
                // Custom emoji or text rule entered by user
                const normCustom = stripVariationSelectors(rawRule).toLowerCase();
                if (normCustom && normDisplay.toLowerCase().includes(normCustom)) {
                    return `Name Flag: ${rawRule}`;
                }
            }
        }

        return null;
    }

    function findMatchedFilterRule(userData, settings, headerElem = null) {
        if (!settings) return null;

        // 1. Check Display Name Flags & Symbols (independent of account origin country)
        const displayNameContent = extractDisplayNameContent(headerElem, userData);
        const matchedNameFlag = findMatchedNameFlagRule(displayNameContent, settings);
        if (matchedNameFlag) {
            return matchedNameFlag;
        }

        if (!userData) return null;

        const locLower = (userData.location || '').toLowerCase();
        const devLower = (userData.device || '').toLowerCase();
        if (!locLower && !devLower) return null;

        const blockedCountries = Array.isArray(settings.blockedCountries) ? settings.blockedCountries : [];
        for (const country of blockedCountries) {
            if (!country) continue;
            const needle = country.trim().toLowerCase();
            if (needle && (locLower.includes(needle) || devLower.includes(needle))) {
                return country.trim();
            }
        }

        const blockedDeviceRegions = Array.isArray(settings.blockedDeviceRegions) ? settings.blockedDeviceRegions : [];
        for (const item of blockedDeviceRegions) {
            if (!item) continue;
            const needle = item.trim().toLowerCase();
            if (needle && (devLower.includes(needle) || locLower.includes(needle))) {
                return item.trim();
            }
        }

        return null;
    }

    function getFilterTargetForUserElement(elem) {
        if (!elem || !elem.closest) return null;
        const tweet = elem.closest('article[data-testid="tweet"]');
        if (!tweet) return null;

        const primaryHeader = tweet.querySelector
            ? tweet.querySelector('[data-testid="User-Name"], [data-testid="UserName"]')
            : null;

        if (!primaryHeader || elem === primaryHeader || elem.contains(primaryHeader) || primaryHeader.contains(elem)) {
            return tweet;
        }

        // Quoted tweet inside the article: prefer its [role="link"] card container
        const roleLink = elem.closest('[role="link"]');
        if (roleLink && tweet.contains(roleLink) && roleLink !== tweet && !roleLink.contains(primaryHeader)) {
            return roleLink;
        }

        // Fallback: walk up to highest container inside the article that does not contain the outer author header
        let curr = elem;
        while (curr.parentElement && curr.parentElement !== tweet && !curr.parentElement.contains(primaryHeader)) {
            curr = curr.parentElement;
        }
        return curr !== elem ? curr : (elem.parentElement || tweet);
    }

    function applyTweetFilterForElement(target, userData, settings, headerElem = null) {
        if (!target) return;
        if (userData) {
            target._xPrimaryLocationData = userData;
        }
        if (headerElem) {
            target._xHeaderElem = headerElem;
        }
        if (target.dataset) {
            target.dataset.xFilterTarget = 'true';
        }

        const effectiveUser = target._xPrimaryLocationData || userData || {};
        const effectiveHeader = target._xHeaderElem || headerElem || null;
        const matchedRule = findMatchedFilterRule(effectiveUser, settings, effectiveHeader);
        const tweetId = target.dataset?.xTweetId || extractTweetIdFromArticle(target) || effectiveUser.screenName;

        if (matchedRule) {
            const filterInfo = {
                reason: matchedRule,
                screenName: effectiveUser.screenName,
                location: effectiveUser.location,
                device: effectiveUser.device,
                tweetId
            };
            const isCustomFriendCard = Boolean(target.classList && target.classList.contains('x-friend-tweet-card'));
            const isAlreadyBlocked = Boolean(target.classList && target.classList.contains('x-tweet-blocked'));
            if (!isCustomFriendCard && !isAlreadyBlocked && !isElementReadyForViewportCollapse(target)) {
                // Tweet is in X's bottom overscan buffer (rect.top >= viewportHeight), scrolled above the viewport
                // (rect.bottom <= 0), still being measured (opacity: 0), or active scroll / collapse budget is saturated.
                // Defer DOM height collapse until the tweet enters the visible viewport so we never shrink
                // offscreen overscan cells and trigger runaway VirtualScroller batch pagination.
                const mediaNodes = target.querySelectorAll ? target.querySelectorAll('video, audio') : [];
                mediaNodes.forEach(media => {
                    try {
                        if (typeof media.pause === 'function') media.pause();
                    } catch (e) {}
                });
                target._xDeferredFilter = filterInfo;
                const enclosingArticle = (target.tagName === 'ARTICLE')
                    ? target
                    : (target.closest ? target.closest('article[data-testid="tweet"]') : null);
                if (enclosingArticle) {
                    if (target !== enclosingArticle) {
                        enclosingArticle._xHasDeferredChildFilter = true;
                    }
                    registerDeferredArticle(enclosingArticle);
                }
                if (isFriendsSyncActive && target.tagName === 'ARTICLE') {
                    const realTweetId = target.dataset?.xTweetId || target.getAttribute?.('data-tweet-id') || extractTweetIdFromArticle(target);
                    if (realTweetId && /^\d+$/.test(String(realTweetId))) {
                        recordTweetSeen(String(realTweetId), target);
                    }
                }
                return;
            }
            delete target._xDeferredFilter;
            recordViewportCollapse(target);
            if (window.XLocationUI && typeof window.XLocationUI.filterTweet === 'function') {
                window.XLocationUI.filterTweet(target, filterInfo);
            } else {
                target.style.display = 'none';
            }
            if (isFriendsSyncActive && target.tagName === 'ARTICLE') {
                const realTweetId = target.dataset?.xTweetId || target.getAttribute?.('data-tweet-id') || extractTweetIdFromArticle(target);
                if (realTweetId && /^\d+$/.test(String(realTweetId))) {
                    recordTweetSeen(String(realTweetId), target);
                }
            }
        } else {
            delete target._xDeferredFilter;
            if (target.classList && target.classList.contains('x-tweet-blocked')) {
                if (window.XLocationUI && typeof window.XLocationUI.unfilterTweet === 'function') {
                    window.XLocationUI.unfilterTweet(target);
                } else {
                    target.style.display = '';
                }
            }
        }
    }

    function reevaluateAllTweets() {
        if (!isContextValid()) return;
        try {
            chrome.storage.local.get([
                'isXLocationEnabled',
                'isXHideAdsEnabled',
                'isXModuleEnabled',
                'isGlobalMasterSwitchEnabled',
                'blockedCountries',
                'blockedDeviceRegions',
                'blockedNameFlags'
            ], (settings) => {
                if (safeHasError() || !settings) return;
                const isModuleActive = settings.isGlobalMasterSwitchEnabled !== false &&
                    settings.isXModuleEnabled !== false;
                const isLocationEnabled = isModuleActive && settings.isXLocationEnabled !== false;
                const shouldHideAds = isModuleActive && settings.isXHideAdsEnabled !== false;

                const articles = document.querySelectorAll('article[data-testid="tweet"]');
                articles.forEach(article => {
                    applyAdStealthState(article, shouldHideAds);
                });

                const targets = document.querySelectorAll('article[data-testid="tweet"], [data-x-filter-target="true"]');
                targets.forEach(target => {
                    if (!isLocationEnabled) {
                        if (window.XLocationUI && typeof window.XLocationUI.unfilterTweet === 'function') {
                            window.XLocationUI.unfilterTweet(target);
                        } else {
                            target.style.display = '';
                        }
                        return;
                    }
                    if (target._xAdCollapsed) return;
                    if (target._xPrimaryLocationData || target._xHeaderElem) {
                        applyTweetFilterForElement(target, target._xPrimaryLocationData, settings, target._xHeaderElem);
                    }
                });
            });
        } catch (err) {}
    }

    let lastReportedDomNotifCount = -1;
    let lastReportedDomDmCount = -1;
    let lastReportedDomSnippet = '';

    function extractUnreadBadgeCount(linkEl) {
        if (!linkEl) return 0;
        const aria = (linkEl.getAttribute && linkEl.getAttribute('aria-label')) || '';
        const ariaMatch = aria.match(/(\d+)\s+unread/i);
        if (ariaMatch && ariaMatch[1]) {
            return parseInt(ariaMatch[1], 10) || 0;
        }
        if (linkEl.querySelectorAll) {
            const subAria = linkEl.querySelector('[aria-label*="unread"]');
            if (subAria) {
                const subText = subAria.getAttribute('aria-label') || '';
                const subMatch = subText.match(/(\d+)\s+unread/i);
                if (subMatch && subMatch[1]) {
                    return parseInt(subMatch[1], 10) || 0;
                }
                const numTxt = (subAria.textContent || '').trim().replace(/\+$/, '');
                if (/^\d+$/.test(numTxt)) {
                    return parseInt(numTxt, 10) || 0;
                }
                return 1;
            }
            const spans = linkEl.querySelectorAll('span');
            for (const sp of spans) {
                const txt = (sp.textContent || '').trim().replace(/\+$/, '');
                if (/^\d+$/.test(txt)) {
                    return parseInt(txt, 10) || 0;
                }
            }
        }
        return 0;
    }

    function scanMobileDomNotifications() {
        if (!isContextValid()) return;
        try {
            const notifLink = document.querySelector('[data-testid="AppTabBar_Notifications_Link"], a[href="/notifications"]');
            const dmLink = document.querySelector('[data-testid="AppTabBar_DirectMessage_Link"], a[href="/messages"], a[href="/i/chat"]');

            let notifCount = extractUnreadBadgeCount(notifLink);
            const dmCount = extractUnreadBadgeCount(dmLink);

            if (notifCount === 0 && typeof document.title === 'string') {
                const titleMatch = document.title.match(/^\((\d+)\)/);
                if (titleMatch && titleMatch[1]) {
                    const totalTitleUnread = parseInt(titleMatch[1], 10) || 0;
                    if (totalTitleUnread > dmCount) {
                        notifCount = totalTitleUnread - dmCount;
                    }
                }
            }

            let latestSnippet = '';
            const path = (window.location && window.location.pathname) || '';
            if (path.startsWith('/notifications')) {
                const firstNotif = document.querySelector('article[data-testid="notification"], [data-testid="cellInnerDiv"] article');
                if (firstNotif) {
                    latestSnippet = (firstNotif.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140);
                }
            }

            if (
                notifCount !== lastReportedDomNotifCount ||
                dmCount !== lastReportedDomDmCount ||
                (notifCount > 0 && latestSnippet && latestSnippet !== lastReportedDomSnippet)
            ) {
                lastReportedDomNotifCount = notifCount;
                lastReportedDomDmCount = dmCount;
                if (latestSnippet) lastReportedDomSnippet = latestSnippet;

                chrome.runtime.sendMessage({
                    action: 'X_SYNC_REGULAR_NOTIFICATIONS',
                    payload: {
                        unreadNotificationsCount: notifCount,
                        unreadDmCount: dmCount,
                        latestNotificationText: latestSnippet,
                        source: 'dom_badge'
                    }
                }, () => {});
            }
        } catch (err) {}
    }

    const SETTINGS_STORAGE_KEYS = [
        'isXLocationEnabled',
        'isXHideAdsEnabled',
        'isXFriendsSyncEnabled',
        'isXModuleEnabled',
        'isGlobalMasterSwitchEnabled',
        'blockedCountries',
        'blockedDeviceRegions',
        'blockedNameFlags'
    ];

    function hydrateLocalUserCacheFromStorage(rawCache) {
        if (!rawCache || typeof rawCache !== 'object') return;
        const entries = Object.entries(rawCache);
        const startIdx = Math.max(0, entries.length - MAX_LOCAL_USER_CACHE);
        const boundedUsers = {};
        for (let i = startIdx; i < entries.length; i++) {
            const [k, v] = entries[i];
            if (k && v && typeof v === 'object' && !v.error) {
                const lower = k.toLowerCase();
                setLocalUserCache(lower, v);
                boundedUsers[lower] = v;
            }
        }
        try {
            if (typeof window !== 'undefined' && typeof window.postMessage === 'function') {
                window.postMessage({
                    type: 'X_USER_LOCATION_RESOLVED',
                    payload: { users: boundedUsers }
                }, '*');
            }
        } catch (e) {}
    }

    function broadcastResolvedUserLocation(screenNameLower, userData) {
        if (!screenNameLower || !userData) return;
        try {
            if (typeof window !== 'undefined' && typeof window.postMessage === 'function') {
                window.postMessage({
                    type: 'X_USER_LOCATION_RESOLVED',
                    payload: { screenName: screenNameLower, userData }
                }, '*');
            }
        } catch (e) {}
    }

    function prefetchUserLocationIfUncached(rawScreenName) {
        if (!rawScreenName || !isContextValid()) return;
        const screenName = String(rawScreenName).trim();
        if (!screenName) return;
        const screenNameLower = screenName.toLowerCase();
        const cached = localUserCache.get(screenNameLower);
        if (cached) {
            broadcastResolvedUserLocation(screenNameLower, cached);
            return;
        }
        if (inflightScreenNames.has(screenNameLower) || isUserLookupOnCooldown(screenNameLower)) {
            return;
        }
        const waiters = [];
        inflightScreenNames.set(screenNameLower, waiters);
        try {
            chrome.runtime.sendMessage({
                action: 'X_FETCH_USER_INFO',
                payload: { screenName }
            }, (response) => {
                inflightScreenNames.delete(screenNameLower);
                const hasErr = safeHasError();
                const userData = (!hasErr && response && response.success && response.data && !response.data.error) ? response.data : null;
                if (userData) {
                    failedUserLookupUntil.delete(screenNameLower);
                    setLocalUserCache(screenNameLower, userData);
                    broadcastResolvedUserLocation(screenNameLower, userData);
                } else {
                    markUserLookupFailed(screenNameLower);
                }
                const activeSettings = cachedSettings;
                for (let i = 0; i < waiters.length; i++) {
                    const w = waiters[i];
                    inflightElements.delete(w.elem);
                    if (userData && w.elem && w.elem.isConnected !== false) {
                        const currentHandle = extractScreenNameFromUserCell(w.elem);
                        if (currentHandle && currentHandle.toLowerCase() !== screenNameLower) {
                            continue;
                        }
                        processedElements.add(w.elem);
                        w.elem._xProcessedScreenName = screenNameLower;
                        if (window.XLocationUI) {
                            window.XLocationUI.renderInlineBadge(w.elem, userData);
                        }
                        w.elem._xLastProcessedText = w.elem.textContent || '';
                        const effSettings = activeSettings || w.settings;
                        if (w.filterTarget && effSettings) {
                            applyTweetFilterForElement(w.filterTarget, userData, effSettings, w.elem);
                        }
                    }
                }
            });
        } catch (err) {
            inflightScreenNames.delete(screenNameLower);
            markUserLookupFailed(screenNameLower);
            for (let i = 0; i < waiters.length; i++) {
                inflightElements.delete(waiters[i].elem);
            }
        }
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('message', (event) => {
            if (event.source !== window || !event.data) return;
            if (event.data.type === 'X_MEDIA_VARIANTS_RESULT' && event.data.payload && event.data.payload.requestId) {
                const entry = pendingMediaVariantRequests.get(event.data.payload.requestId);
                if (entry) {
                    pendingMediaVariantRequests.delete(event.data.payload.requestId);
                    clearTimeout(entry.timer);
                    entry.resolve(event.data.payload);
                }
                return;
            }
            if (event.data.type === 'X_PREFETCH_USERS' && event.data.payload && Array.isArray(event.data.payload.screenNames)) {
                if (isUserActivelyScrolling || inflightScreenNames.size >= 4) return;
                const names = event.data.payload.screenNames.slice(0, 4);
                for (let i = 0; i < names.length; i++) {
                    if (inflightScreenNames.size >= 4) break;
                    prefetchUserLocationIfUncached(names[i]);
                }
            }
        });
    }

    function withObserverSettings(cb) {
        if (cachedSettings) {
            cb(cachedSettings);
            return;
        }
        const keysToRead = hasHydratedStorageCache
            ? SETTINGS_STORAGE_KEYS
            : [...SETTINGS_STORAGE_KEYS, 'x_location_cache_v4'];
        chrome.storage.local.get(keysToRead, (settings) => {
            if (safeHasError() || !settings) return;
            if (!hasHydratedStorageCache) {
                hasHydratedStorageCache = true;
                if (settings.x_location_cache_v4) {
                    hydrateLocalUserCacheFromStorage(settings.x_location_cache_v4);
                    delete settings.x_location_cache_v4;
                }
            }
            cachedSettings = settings;
            cb(settings);
        });
    }

    function processUserElement(elem, settings, shouldHideAds) {
        if (!elem || !isContextValid()) return;

        const enclosingArticle = elem.closest ? elem.closest('article[data-testid="tweet"]') : null;
        const isEnclosingAd = enclosingArticle ? checkIsAdTweet(enclosingArticle) : false;
        if (enclosingArticle && (enclosingArticle._xAdCollapsed || (shouldHideAds && isEnclosingAd))) {
            return;
        }

        const filterTarget = getFilterTargetForUserElement(elem);
        const needsFilterAttachment = Boolean(filterTarget && !filterTarget._xPrimaryLocationData);

        const currentText = elem.textContent || '';
        if (processedElements.has(elem) && elem._xLastProcessedText === currentText && !needsFilterAttachment) {
            return;
        }
        if (inflightElements.has(elem) && elem._xInflightText === currentText) {
            return;
        }

        const screenName = extractScreenNameFromUserCell(elem);
        if (!screenName) return;
        const screenNameLower = screenName.toLowerCase();

        if (processedElements.has(elem)) {
            if (elem._xProcessedScreenName === screenNameLower && !needsFilterAttachment) {
                elem._xLastProcessedText = currentText;
                return;
            }
            processedElements.delete(elem);
            inflightElements.delete(elem);
        }

        if (filterTarget && elem._xProcessedScreenName && elem._xProcessedScreenName !== screenNameLower) {
            delete filterTarget._xPrimaryLocationData;
            delete filterTarget._xDeferredFilter;
            if (filterTarget.classList && filterTarget.classList.contains('x-tweet-blocked')) {
                if (window.XLocationUI && typeof window.XLocationUI.unfilterTweet === 'function') {
                    window.XLocationUI.unfilterTweet(filterTarget);
                } else {
                    filterTarget.style.display = '';
                    filterTarget.classList.remove('x-tweet-blocked');
                }
            }
        }

        // 1. Synchronous in-memory cache hit: badge & filter in 0ms without IPC roundtrip
        const cachedUserData = localUserCache.get(screenNameLower);
        if (cachedUserData) {
            processedElements.add(elem);
            elem._xProcessedScreenName = screenNameLower;
            if (window.XLocationUI) {
                window.XLocationUI.renderInlineBadge(elem, cachedUserData);
            }
            elem._xLastProcessedText = elem.textContent || '';
            if (filterTarget) {
                applyTweetFilterForElement(filterTarget, cachedUserData, settings, elem);
            }
            return;
        }

        // 2. Apply immediate Display-Name Flag filter even before async location resolves
        if (filterTarget) {
            applyTweetFilterForElement(filterTarget, filterTarget._xPrimaryLocationData || { screenName }, settings, elem);
        }

        if (isUserLookupOnCooldown(screenNameLower)) {
            return;
        }

        // 3. Deduplicate in-flight IPC requests for the same screenName
        inflightElements.add(elem);
        elem._xInflightText = currentText;
        const existingWaiters = inflightScreenNames.get(screenNameLower);
        if (existingWaiters) {
            existingWaiters.push({ elem, filterTarget, settings });
            return;
        }

        const waiters = [{ elem, filterTarget, settings }];
        inflightScreenNames.set(screenNameLower, waiters);

        try {
            chrome.runtime.sendMessage({
                action: 'X_FETCH_USER_INFO',
                payload: { screenName }
            }, (response) => {
                inflightScreenNames.delete(screenNameLower);
                const hasErr = safeHasError();
                const userData = (!hasErr && response && response.success && response.data && !response.data.error) ? response.data : null;
                if (userData) {
                    failedUserLookupUntil.delete(screenNameLower);
                    setLocalUserCache(screenNameLower, userData);
                    broadcastResolvedUserLocation(screenNameLower, userData);
                } else {
                    markUserLookupFailed(screenNameLower);
                }
                const activeSettings = cachedSettings || settings;
                for (let i = 0; i < waiters.length; i++) {
                    const w = waiters[i];
                    inflightElements.delete(w.elem);
                    if (userData && w.elem && w.elem.isConnected !== false) {
                        const currentHandle = extractScreenNameFromUserCell(w.elem);
                        if (currentHandle && currentHandle.toLowerCase() !== screenNameLower) {
                            continue;
                        }
                        processedElements.add(w.elem);
                        w.elem._xProcessedScreenName = screenNameLower;
                        if (window.XLocationUI) {
                            window.XLocationUI.renderInlineBadge(w.elem, userData);
                        }
                        w.elem._xLastProcessedText = w.elem.textContent || '';
                        if (w.filterTarget) {
                            applyTweetFilterForElement(w.filterTarget, userData, activeSettings, w.elem);
                        }
                    }
                }
            });
        } catch (err) {
            inflightScreenNames.delete(screenNameLower);
            markUserLookupFailed(screenNameLower);
            for (let i = 0; i < waiters.length; i++) {
                inflightElements.delete(waiters[i].elem);
            }
            if (observer) observer.disconnect();
        }
    }

    function scanDOM() {
        if (!isContextValid()) {
            if (observer) observer.disconnect();
            return;
        }
        // Use a non-resetting throttle so DOM mutations coalesce into a single async pass
        // AFTER X's VirtualScroller finishes its synchronous commit and ResizeObserver measurement.
        if (scanTimeout) return;

        scanTimeout = setTimeout(() => {
            scanTimeout = null;
            if (!isContextValid()) {
                if (observer) observer.disconnect();
                return;
            }
            try {
                withObserverSettings((settings) => {
                    if (!settings) return;

                    if ((window.__X414_MOBILE__ || window.ReactNativeWebView) &&
                        window.XLocationUI &&
                        typeof window.XLocationUI.ensureMobileSettingsTrigger === 'function') {
                        window.XLocationUI.ensureMobileSettingsTrigger({
                            pendingIncomingCount: window.__X414_PENDING_INVITES__ || 0
                        });
                        scanMobileDomNotifications();
                    }

                    const articles = document.querySelectorAll('article[data-testid="tweet"]');
                    if (settings.isGlobalMasterSwitchEnabled === false || settings.isXModuleEnabled === false) {
                        isFriendsSyncActive = false;
                        articles.forEach(article => {
                            applyAdStealthState(article, false);
                        });
                        return;
                    }

                    const shouldHideAds = settings.isXHideAdsEnabled !== false;
                    articles.forEach(article => {
                        applyAdStealthState(article, shouldHideAds);
                    });

                    isFriendsSyncActive = settings.isXFriendsSyncEnabled !== false;
                    if (isFriendsSyncActive) {
                        scanTweetsForFriendsSync(false, articles);
                    }

                    if (settings.isXLocationEnabled === false) {
                        return;
                    }

                    const userNames = document.querySelectorAll('[data-testid="User-Name"], [data-testid="UserName"], [data-testid="UserCell"]');
                    userNames.forEach(elem => {
                        processUserElement(elem, settings, shouldHideAds);
                    });
                });
            } catch (err) {
                if (observer) observer.disconnect();
            }
        }, 50);
    }

    // Track explicit user interactions (click, like, expand, video play) as immediate "seen"
    function handleUserInteraction(e) {
        if (!isFriendsSyncActive || !isContextValid() || !e.target || !e.target.closest) return;
        if (e.target.closest('.x-force-friend-btn, .x-forced-dismiss-btn, .x-forced-dismiss-all-btn, .x-force-comments-section, .vsc-download-btn, .x-location-info-btn, .x-friend-seen-badge, #x-414-nav-trigger, #x-414-floating-pill')) return;
        const article = e.target.closest('article[data-testid="tweet"]');
        if (!article || article._xAdCollapsed || checkIsAdTweet(article)) return;
        const tweetId = article.dataset?.xTweetId || extractTweetIdFromArticle(article);
        if (tweetId) {
            recordTweetSeen(tweetId, article);
        }
    }

    document.addEventListener('click', handleUserInteraction, { capture: true, passive: true });
    document.addEventListener('play', handleUserInteraction, { capture: true, passive: true });

    // Lightweight passive scroll listener: zero DOM queries or forced reflows during scroll
    let scrollCleanupTimer = null;
    function handleWindowScrollForSeenCards() {
        isUserActivelyScrolling = true;
        if (scrollIdleCollapseTimer) {
            clearTimeout(scrollIdleCollapseTimer);
        }
        scrollIdleCollapseTimer = setTimeout(() => {
            scrollIdleCollapseTimer = null;
            isUserActivelyScrolling = false;
            maybeResetCollapseWindow();
            if (pendingDeferredArticles.size > 0) {
                scheduleDeferredViewportFlush();
            }
        }, 150);

        if (!isFriendsSyncActive || scrollCleanupTimer) return;
        scrollCleanupTimer = setTimeout(() => {
            scrollCleanupTimer = null;
            if (window.XLocationUI && typeof window.XLocationUI.removeSeenCardsScrolledPast === 'function') {
                window.XLocationUI.removeSeenCardsScrolledPast();
            }
        }, 300);
    }

    window.addEventListener('scroll', handleWindowScrollForSeenCards, { passive: true });

    // Listen for background sync broadcasts so checkmarks appear live
    try {
        if (chrome.runtime && chrome.runtime.onMessage) {
            chrome.runtime.onMessage.addListener((request) => {
                if (request && (request.action === 'X_FRIENDS_SEEN_UPDATED' || request.action === 'X_FRIENDS_DISMISS_UPDATED')) {
                    if (request.action === 'X_FRIENDS_DISMISS_UPDATED' && request.payload) {
                        const rawIds = request.payload.tweetIds || (request.payload.tweetId ? [request.payload.tweetId] : []);
                        const commentIdsMap = request.payload.commentIdsMap || {};
                        rawIds.forEach(rawId => {
                            const dismissedId = String(rawId || '').trim();
                            if (dismissedId) {
                                recordLocalDismissal(dismissedId, commentIdsMap[dismissedId] || null);
                                if (cachedTimelineData && Array.isArray(cachedTimelineData.unseenForcedPosts)) {
                                    cachedTimelineData.unseenForcedPosts = cachedTimelineData.unseenForcedPosts.filter(
                                        p => p && String(p.tweetId || p) !== dismissedId
                                    );
                                }
                            }
                        });
                    }
                    scanTweetsForFriendsSync(true);
                    syncFriendsTimelineUI(true);
                }
            });
        }
        if (chrome.storage && chrome.storage.onChanged) {
            chrome.storage.onChanged.addListener((changes, area) => {
                if (area === 'local' && (
                    changes.blockedCountries ||
                    changes.blockedDeviceRegions ||
                    changes.blockedNameFlags ||
                    changes.isXLocationEnabled ||
                    changes.isXHideAdsEnabled ||
                    changes.isXFriendsSyncEnabled ||
                    changes.isXModuleEnabled ||
                    changes.isGlobalMasterSwitchEnabled
                )) {
                    cachedSettings = null;
                    reevaluateAllTweets();
                    if (changes.isXHideAdsEnabled || changes.isXFriendsSyncEnabled || changes.isXModuleEnabled || changes.isGlobalMasterSwitchEnabled) {
                        scanDOM();
                    }
                }
            });
        }
    } catch (e) {}

    function isIgnoredExtensionNode(node) {
        if (!node || node.nodeType !== 1 || !node.classList) return false;
        const testId = node.getAttribute ? node.getAttribute('data-testid') : '';
        return (
            testId === 'app-text-transition-container' ||
            node.classList.contains('x-location-inline-badge') ||
            node.classList.contains('x-force-friend-btn-wrap') ||
            node.classList.contains('x-force-friend-btn') ||
            node.classList.contains('x-force-comments-section') ||
            node.classList.contains('x-force-comment-composer') ||
            node.classList.contains('x-force-comments-list') ||
            node.classList.contains('x-force-comment-item') ||
            node.classList.contains('vsc-download-btn') ||
            node.classList.contains('x-tweet-filtered-placeholder') ||
            node.classList.contains('x-friend-seen-badge') ||
            node.classList.contains('x-friends-tab-presentation') ||
            node.classList.contains('x-card-badge') ||
            node.id === 'x-location-hovercard-root' ||
            node.id === 'x-414-floating-pill' ||
            node.id === 'x-414-nav-trigger' ||
            node.id === 'vsc-controller-host'
        );
    }

    // Start MutationObserver (ignore removal-only mutations and counter text updates to prevent re-scan loops)
    observer = new MutationObserver((mutations) => {
        if (typeof document === 'undefined' || !document) return;
        if (!Array.isArray(mutations) || mutations.length === 0) {
            scanDOM();
            return;
        }
        let hasRelevantMutation = false;
        const canCheckForcedFeedRemoval = isFriendsSyncActive && hasLoadedTimelineOnce && typeof document.getElementById === 'function' && !document.getElementById('x-forced-home-feed');
        for (let i = 0; i < mutations.length; i++) {
            const m = mutations[i];
            if (canCheckForcedFeedRemoval && m.removedNodes && m.removedNodes.length > 0) {
                for (let j = 0; j < m.removedNodes.length; j++) {
                    const rn = m.removedNodes[j];
                    if (!rn || rn.nodeType !== 1 || rn._xIntentionallyRemoved) continue;
                    const forcedFeedDescendant = (rn.id === 'x-forced-home-feed')
                        ? rn
                        : (rn.querySelector ? rn.querySelector('#x-forced-home-feed') : null);
                    if (forcedFeedDescendant && !forcedFeedDescendant._xIntentionallyRemoved) {
                        hasRelevantMutation = true;
                        break;
                    }
                }
                if (hasRelevantMutation) break;
            }
            if (!m.addedNodes || m.addedNodes.length === 0) continue;
            const target = m.target;
            if (
                target &&
                target.closest &&
                target.closest('[data-testid="app-text-transition-container"], .x-location-inline-badge, .x-force-friend-btn-wrap, .x-force-comments-section, .vsc-download-btn, .x-tweet-filtered-placeholder, .x-friends-tab-badge, .x-friends-tab-presentation, .x-friends-filter-pill, .x-forced-home-title, .x-friends-load-more-btn, .x-card-badge, #x-414-nav-trigger, #x-414-floating-pill, #vsc-controller-host')
            ) {
                continue;
            }
            let hasNonExtensionAddedNode = false;
            for (let k = 0; k < m.addedNodes.length; k++) {
                const addedNode = m.addedNodes[k];
                if (!addedNode) continue;
                if (addedNode.nodeType === 1) {
                    if (!isIgnoredExtensionNode(addedNode)) {
                        hasNonExtensionAddedNode = true;
                        break;
                    }
                } else if (
                    target &&
                    target.closest &&
                    target.closest('[data-testid="User-Name"], [data-testid="UserName"], [data-testid="UserCell"]')
                ) {
                    hasNonExtensionAddedNode = true;
                    break;
                }
            }
            if (!hasNonExtensionAddedNode) continue;
            hasRelevantMutation = true;
            break;
        }
        if (hasRelevantMutation) {
            scanDOM();
        }
    });

    // Periodic live timeline refresh so forced posts and friend sync updates appear automatically without manual refresh
    const liveSyncInterval = setInterval(() => {
        if (!isFriendsSyncActive || !isContextValid()) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        syncFriendsTimelineUI(false);
    }, 15000);
    if (typeof liveSyncInterval?.unref === 'function') {
        liveSyncInterval.unref();
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && isFriendsSyncActive && isContextValid()) {
                syncFriendsTimelineUI(true);
            }
        });
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('focus', () => {
            if (isFriendsSyncActive && isContextValid()) {
                syncFriendsTimelineUI(true);
            }
        });
    }

    let bodyObserved = false;
    function attachBodyObserver() {
        if (bodyObserved || !isContextValid() || !document.body) return false;
        bodyObserved = true;
        observer.observe(document.body, { childList: true, subtree: true });
        scanDOM();
        return true;
    }

    function initObserver() {
        if (!isContextValid()) return;
        if (attachBodyObserver()) return;

        document.addEventListener('DOMContentLoaded', () => {
            attachBodyObserver();
        });

        if (document.documentElement) {
            const bodyWaitObs = new MutationObserver(() => {
                if (attachBodyObserver()) {
                    bodyWaitObs.disconnect();
                }
            });
            bodyWaitObs.observe(document.documentElement, { childList: true });
        }
    }

    initObserver();
})();
