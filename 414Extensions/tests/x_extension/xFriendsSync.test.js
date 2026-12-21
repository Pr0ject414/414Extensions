import { jest } from '@jest/globals';
import { webcrypto } from 'crypto';
import { XFriendsSyncManager } from '../../x_extension/xFriendsSync.js';

if (!globalThis.crypto || !globalThis.crypto.subtle) {
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}

// In-memory Nostr relay simulator for end-to-end handshake and seen-post sync tests
class MockNostrRelayHub {
    constructor() {
        this.events = new Map(); // `${pubkey}:${kind}:${dTag}` -> event
    }

    createSocket() {
        const hub = this;
        const ws = {
            readyState: 0,
            onopen: null,
            onmessage: null,
            onerror: null,
            onclose: null,
            send(raw) {
                const msg = JSON.parse(raw);
                const type = msg[0];
                if (type === 'EVENT') {
                    const ev = msg[1];
                    const dTag = (ev.tags || []).find(t => t[0] === 'd')?.[1] || '';
                    hub.events.set(`${ev.pubkey}:${ev.kind}:${dTag}`, ev);
                    setTimeout(() => {
                        if (ws.onmessage) {
                            ws.onmessage({ data: JSON.stringify(['OK', ev.id, true, '']) });
                        }
                    }, 5);
                } else if (type === 'REQ') {
                    const subId = msg[1];
                    const filters = msg.slice(2);
                    setTimeout(() => {
                        // Real Nostr relays return matching events newest-first (created_at DESC)
                        const matching = Array.from(hub.events.values())
                            .filter(ev => hub.matchesAnyFilter(ev, filters))
                            .sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
                        for (const ev of matching) {
                            if (ws.onmessage) {
                                ws.onmessage({ data: JSON.stringify(['EVENT', subId, ev]) });
                            }
                        }
                        if (ws.onmessage) {
                            ws.onmessage({ data: JSON.stringify(['EOSE', subId]) });
                        }
                    }, 5);
                }
            },
            close() {
                ws.readyState = 3;
                if (ws.onclose) ws.onclose();
            }
        };
        setTimeout(() => {
            ws.readyState = 1;
            if (ws.onopen) ws.onopen();
        }, 2);
        return ws;
    }

    matchesAnyFilter(ev, filters) {
        return filters.some(f => {
            if (f.kinds && !f.kinds.includes(ev.kind)) return false;
            if (f.authors && !f.authors.includes(ev.pubkey)) return false;
            if (f['#d']) {
                const dVals = (ev.tags || []).filter(t => t[0] === 'd').map(t => t[1]);
                if (!f['#d'].some(reqD => dVals.includes(reqD))) return false;
            }
            if (f['#t']) {
                const tVals = (ev.tags || []).filter(t => t[0] === 't').map(t => t[1]);
                if (!f['#t'].some(reqT => tVals.includes(reqT))) return false;
            }
            return true;
        });
    }
}

describe('XFriendsSyncManager', () => {
    let storageMap;
    let relayHub;

    beforeEach(() => {
        storageMap = new Map();
        relayHub = new MockNostrRelayHub();

        global.chrome = {
            storage: {
                local: {
                    get: jest.fn(async (keys) => {
                        const out = {};
                        const list = Array.isArray(keys) ? keys : [keys];
                        for (const k of list) {
                            if (storageMap.has(k)) out[k] = storageMap.get(k);
                        }
                        return out;
                    }),
                    set: jest.fn(async (obj) => {
                        for (const [k, v] of Object.entries(obj)) {
                            storageMap.set(k, JSON.parse(JSON.stringify(v)));
                        }
                    })
                }
            },
            tabs: {
                query: jest.fn((q, cb) => cb && cb([])),
                sendMessage: jest.fn().mockResolvedValue({})
            }
        };
    });

    test('should perform full mutual handshake and sync seen tweets between Alice and Bob over Nostr', async () => {
        const aliceManager = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket()
        });
        const bobManager = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket()
        });

        // 1. Alice sets her identity and marks two tweets as seen
        await aliceManager.setIdentity('alice@example.com', 'Alice');
        await aliceManager.markTweetsSeen(['1850000000000000001', '1850000000000000002']);
        await aliceManager.publishMySeenSnapshot();

        // 2. Alice invites Bob by email
        const aliceStateAfterInvite = await aliceManager.addFriend('bob@example.com');
        expect(aliceStateAfterInvite.friends).toEqual([
            expect.objectContaining({
                email: 'bob@example.com',
                status: 'pending_outgoing'
            })
        ]);

        // 3. Bob sets his identity and syncs -> should discover Alice's incoming invite
        storageMap.clear(); // Separate browser storage for Bob
        const bobState1 = await bobManager.setIdentity('bob@example.com', 'Bob');
        expect(bobState1.friends).toEqual([
            expect.objectContaining({
                email: 'alice@example.com',
                status: 'pending_incoming'
            })
        ]);

        // 4. Bob accepts Alice's request -> unlocks Alice's seenFeedKey and pulls her seen tweets!
        const bobState2 = await bobManager.acceptFriend('alice@example.com');
        expect(bobState2.friends).toEqual([
            expect.objectContaining({
                email: 'alice@example.com',
                status: 'connected',
                seenCount: 2
            })
        ]);

        // 5. Bob checks if tweets were seen by friends
        const seenLookup = bobManager.checkTweetsSeen([
            '1850000000000000001',
            '1850000000000000002',
            '9999999999999999999'
        ]);
        expect(seenLookup).toEqual({
            '1850000000000000001': ['Alice (alice@example.com)'],
            '1850000000000000002': ['Alice (alice@example.com)']
        });

        // 6. Alice syncs -> discovers Bob's reciprocal handshake and promotes Bob to connected
        const aliceStateConnected = await aliceManager.syncWithRelays();
        expect(aliceStateConnected.friends).toEqual([
            expect.objectContaining({
                email: 'bob@example.com',
                status: 'connected'
            })
        ]);
    });

    test('should prune expired Snowflake Tweet IDs older than 14 days while keeping recent ones', async () => {
        const manager = new XFriendsSyncManager({ relays: [] });
        await manager.init();

        const nowMs = Date.now();
        const recentSnowflake = String(((BigInt(nowMs - 1000 * 60 * 60) - 1288834974657n) << 22n));
        const expiredSnowflake = String(((BigInt(nowMs - 30 * 24 * 60 * 60 * 1000) - 1288834974657n) << 22n));

        expect(manager.isSnowflakeWithinAge(recentSnowflake, nowMs)).toBe(true);
        expect(manager.isSnowflakeWithinAge(expiredSnowflake, nowMs)).toBe(false);
        expect(manager.isValidRecentTweetId(recentSnowflake)).toBe(true);
        expect(manager.isValidRecentTweetId('not-a-tweet-id')).toBe(false);
    });

    test('should keep receiving updates when a friend reinstalls/rotates keys and relay returns newest handshake before old handshake', async () => {
        const aliceManager = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket()
        });
        const bobOldInstall = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket()
        });

        // Yesterday: Alice and Bob connect and Bob sees tweet 111
        await aliceManager.setIdentity('alice@example.com', 'Alice');
        await aliceManager.addFriend('bob@example.com');

        storageMap.clear();
        await bobOldInstall.setIdentity('bob@example.com', 'Bob');
        await bobOldInstall.acceptFriend('alice@example.com');
        await bobOldInstall.markTweetsSeen(['1850000000000000111']);
        await bobOldInstall.publishMySeenSnapshot();

        // Today: Bob reinstalls extension (fresh storage -> new pubkey & seenFeedKey) and sees tweet 222
        storageMap.clear();
        const bobNewInstall = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket()
        });
        await bobNewInstall.setIdentity('bob@example.com', 'Bob');
        await bobNewInstall.addFriend('alice@example.com');
        await bobNewInstall.markTweetsSeen(['1850000000000000222']);
        await bobNewInstall.publishMySeenSnapshot();

        // Alice syncs: relay returns Bob's NEW handshake first and Bob's OLD handshake second
        const aliceState = await aliceManager.syncWithRelays();
        expect(aliceState.friends[0].status).toBe('connected');
        expect(aliceState.friends[0].pubkeyHex).toBeUndefined(); // public state hides raw key
        expect(aliceManager.state.friends['bob@example.com'].pubkeyHex).toBe(bobNewInstall.state.identity.pubkeyHex);

        // Alice should see both Bob's new seen tweet (222) and old seen tweet (111)
        const seen = aliceManager.checkTweetsSeen(['1850000000000000111', '1850000000000000222']);
        expect(seen['1850000000000000222']).toEqual(['Bob (bob@example.com)']);
        expect(seen['1850000000000000111']).toEqual(['Bob (bob@example.com)']);
    });

    test('should sync forced posts and rich tweet metadata for the Friends Timeline and unseen Home injection', async () => {
        const aliceManager = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket()
        });
        const bobManager = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket()
        });

        await aliceManager.setIdentity('alice@example.com', 'Alice');
        await aliceManager.addFriend('bob@example.com');

        storageMap.clear();
        await bobManager.setIdentity('bob@example.com', 'Bob');
        await bobManager.acceptFriend('alice@example.com');
        await aliceManager.syncWithRelays();

        // Alice sees a normal post with metadata and forces a second post to Bob
        await aliceManager.markTweetsSeen(['1850000000000000500'], {
            '1850000000000000500': {
                screenName: 'technews',
                authorName: 'Tech News',
                text: 'Regular seen post about web browsers'
            }
        });
        await aliceManager.forceTweetToFriends('1850000000000000999', {
            screenName: 'breaking',
            authorName: 'Breaking Updates',
            text: 'Must-see post forced by Alice!',
            media: [{ type: 'photo', url: 'https://pbs.twimg.com/media/sample.jpg' }]
        });

        // Bob syncs with relays
        await bobManager.syncWithRelays();

        const bobTimeline = bobManager.getFriendsTimelineData();
        expect(bobTimeline.timelinePosts.length).toBe(2);

        // Forced post should be sorted first and appear in unseenForcedPosts
        expect(bobTimeline.timelinePosts[0]).toEqual(expect.objectContaining({
            tweetId: '1850000000000000999',
            isForced: true,
            forcedBy: ['Alice (alice@example.com)'],
            seenBy: ['Alice (alice@example.com)'],
            isSeenByMe: false,
            meta: expect.objectContaining({
                screenName: 'breaking',
                authorName: 'Breaking Updates',
                text: 'Must-see post forced by Alice!'
            })
        }));

        expect(bobTimeline.unseenForcedPosts.length).toBe(1);
        expect(bobTimeline.unseenForcedPosts[0].tweetId).toBe('1850000000000000999');

        // When Bob sees the forced post, it must NOT disappear from unseenForcedPosts or timelinePosts —
        // it should remain in both with isSeenByMe: true until explicitly dismissed
        await bobManager.markTweetsSeen(['1850000000000000999']);
        const bobTimelineAfterSeen = bobManager.getFriendsTimelineData();
        expect(bobTimelineAfterSeen.unseenForcedPosts.length).toBe(1);
        expect(bobTimelineAfterSeen.unseenForcedPosts[0].tweetId).toBe('1850000000000000999');
        expect(bobTimelineAfterSeen.unseenForcedPosts[0].isSeenByMe).toBe(true);
        expect(bobTimelineAfterSeen.timelinePosts[0].tweetId).toBe('1850000000000000999');
        expect(bobTimelineAfterSeen.timelinePosts[0].isSeenByMe).toBe(true);

        // Bob dismisses the forced post from his Home feed -> removed from unseenForcedPosts and marked seen
        await bobManager.dismissForcedTweet('1850000000000000999');
        const bobTimelineAfterDismiss = bobManager.getFriendsTimelineData();
        expect(bobTimelineAfterDismiss.unseenForcedPosts.length).toBe(0);
        expect(bobTimelineAfterDismiss.timelinePosts[0].isSeenByMe).toBe(true);

        // Alice unforces the post -> Bob syncs and sees it is no longer forced
        await aliceManager.unforceTweet('1850000000000000999');
        await bobManager.syncWithRelays();
        const statusCheck = bobManager.checkTweetsSyncStatus(['1850000000000000999']);
        expect(statusCheck.forcedMap['1850000000000000999']).toBeUndefined();
    });

    test('hydrateTweets should fetch rich post metadata (text, playable video MP4, quoted tweet, parent reply) and filter out deleted tweets', async () => {
        const mockFetch = jest.fn(async (url) => {
            if (url.includes('id=2113362791734341682')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        id_str: '2113362791734341682',
                        created_at: 'Wed Oct 22 20:09:49 +0000 2026',
                        text: 'Watch this clip &amp; enjoy https://t.co/vidlink',
                        favorite_count: 1420,
                        conversation_count: 85,
                        user: {
                            name: 'Video Creator',
                            screen_name: 'vidcreator',
                            is_blue_verified: true,
                            profile_image_url_https: 'https://pbs.twimg.com/profile_images/1/avatar_normal.jpg'
                        },
                        entities: {
                            media: [{ url: 'https://t.co/vidlink' }],
                            urls: []
                        },
                        mediaDetails: [
                            {
                                type: 'video',
                                media_url_https: 'https://pbs.twimg.com/ext_tw_video_thumb/poster.jpg',
                                video_info: {
                                    variants: [
                                        { bitrate: 256000, content_type: 'video/mp4', url: 'https://video.twimg.com/low.mp4' },
                                        { bitrate: 2176000, content_type: 'video/mp4', url: 'https://video.twimg.com/high.mp4' }
                                    ]
                                }
                            }
                        ],
                        parent: {
                            id_str: '2113360000000000000',
                            text: 'Original thread starter',
                            user: {
                                name: 'Thread Starter',
                                screen_name: 'starter'
                            }
                        }
                    })
                };
            }
            if (url.includes('id=2113364772632838435')) {
                return {
                    ok: false,
                    status: 404
                };
            }
            return { ok: false, status: 500 };
        });

        const manager = new XFriendsSyncManager({
            relays: ['wss://relay1.test'],
            webSocketFactory: (url) => hub.connect(url),
            fetchFn: mockFetch
        });
        await manager.init();

        // Simulate friend having seen both a valid video tweet and a deleted tweet (bare IDs)
        manager.state.friends['morgkorg'] = {
            email: 'morgkorg',
            displayName: 'morgkorg',
            status: 'connected'
        };
        manager.state.friendSeenMap['morgkorg'] = ['2113362791734341682', '2113364772632838435'];
        manager.rebuildIndex();

        const res = await manager.hydrateTweets(['2113362791734341682', '2113364772632838435']);
        expect(res.hydrated['2113362791734341682']).toEqual(expect.objectContaining({
            id: '2113362791734341682',
            screenName: 'vidcreator',
            authorName: 'Video Creator',
            isVerified: true,
            text: 'Watch this clip & enjoy',
            favoriteCount: 1420,
            replyCount: 85,
            isHydrated: true,
            media: [
                expect.objectContaining({
                    type: 'video',
                    posterUrl: 'https://pbs.twimg.com/ext_tw_video_thumb/poster.jpg',
                    videoUrl: 'https://video.twimg.com/high.mp4'
                })
            ],
            parentTweet: expect.objectContaining({
                screenName: 'starter',
                text: 'Original thread starter'
            })
        }));

        expect(res.hydrated['2113364772632838435'].isUnavailable).toBe(true);

        // Deleted/unavailable tweets should be excluded from getFriendsTimelineData()
        const timeline = manager.getFriendsTimelineData();
        expect(timeline.timelinePosts.map(p => p.tweetId)).toEqual(['2113362791734341682']);
    });

    test('should self-sync identity keys, friends, seen posts, forced posts, and filter preferences between Desktop and Mobile Pixel', async () => {
        const desktopManager = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket()
        });
        const friendBob = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket()
        });

        // 1. Desktop user configures blocklists/preferences and sets identity
        await global.chrome.storage.local.set({
            blockedCountries: ['India', 'Russia'],
            blockedDeviceRegions: ['Turkey Android App'],
            blockedNameFlags: ['🇺🇦', '🇮🇱'],
            isXLocationEnabled: true,
            isXHideAdsEnabled: true,
            isXAlwaysMuteEnabled: false,
            xVolumeLevel: 42
        });

        await desktopManager.setIdentity('user414@pixel.dev', 'User414');
        await desktopManager.markTweetsSeen(['1850000000000000701']);
        await desktopManager.forceTweetToFriends('1850000000000000702', {
            screenName: 'user414',
            authorName: 'User414',
            text: 'Forced from Desktop'
        });
        await desktopManager.addFriend('bob@example.com', 'Bob');

        const desktopKeys = { ...desktopManager.state.identity };

        // 2. Friend Bob accepts User414 and forces a post to User414
        storageMap.clear();
        await friendBob.setIdentity('bob@example.com', 'Bob');
        await friendBob.acceptFriend('user414@pixel.dev');
        await friendBob.forceTweetToFriends('1850000000000000888', {
            screenName: 'bob',
            authorName: 'Bob',
            text: 'Check this out on your Pixel!'
        });

        // 3. Mobile Pixel starts with empty storage and signs in with the same email 'user414@pixel.dev'
        storageMap.clear();
        const notifications = [];
        const mobileManager = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket(),
            onNotification: (notif) => notifications.push(notif)
        });

        const mobilePublicState = await mobileManager.setIdentity('user414@pixel.dev');

        // Mobile should have automatically adopted Desktop's canonical Nostr keypair and seenFeedKeyHex
        expect(mobileManager.state.identity.privKeyHex).toBe(desktopKeys.privKeyHex);
        expect(mobileManager.state.identity.pubkeyHex).toBe(desktopKeys.pubkeyHex);
        expect(mobileManager.state.identity.seenFeedKeyHex).toBe(desktopKeys.seenFeedKeyHex);
        expect(mobileManager.state.identity.displayName).toBe('User414');

        // Mobile should have inherited Desktop's seen posts, forced posts, and connected friend Bob
        expect(mobileManager.mySeenSet.has('1850000000000000701')).toBe(true);
        expect(mobileManager.mySeenSet.has('1850000000000000702')).toBe(true);
        expect(mobileManager.state.myForcedMap['1850000000000000702']).toBeDefined();
        expect(mobilePublicState.friends).toEqual([
            expect.objectContaining({
                email: 'bob@example.com',
                status: 'connected'
            })
        ]);

        // Mobile should also have synced Desktop's blocklists and toggles into its local storage
        const mobilePrefs = await global.chrome.storage.local.get([
            'blockedCountries',
            'blockedDeviceRegions',
            'blockedNameFlags',
            'isXHideAdsEnabled',
            'xVolumeLevel'
        ]);
        expect(mobilePrefs.blockedCountries).toEqual(['India', 'Russia']);
        expect(mobilePrefs.blockedDeviceRegions).toEqual(['Turkey Android App']);
        expect(mobilePrefs.blockedNameFlags).toEqual(['🇺🇦', '🇮🇱']);
        expect(mobilePrefs.isXHideAdsEnabled).toBe(true);
        expect(mobilePrefs.xVolumeLevel).toBe(42);

        // Mobile should have detected Bob's newly forced post and fired onNotification
        expect(notifications.length).toBeGreaterThanOrEqual(1);
        expect(notifications[0].newForcedPosts).toEqual([
            expect.objectContaining({
                tweetId: '1850000000000000888',
                forcedBy: ['Bob (bob@example.com)']
            })
        ]);

        // 4. Removing a friend on Mobile rotates seenFeedKeyHex and bumps feedKeyUpdatedAt;
        // syncing on Desktop should adopt the rotated seenFeedKeyHex and remove Bob
        const oldFeedKey = mobileManager.state.identity.seenFeedKeyHex;
        await mobileManager.removeFriend('bob@example.com');
        const rotatedFeedKey = mobileManager.state.identity.seenFeedKeyHex;
        expect(rotatedFeedKey).not.toBe(oldFeedKey);

        await desktopManager.syncWithRelays();
        expect(desktopManager.state.identity.seenFeedKeyHex).toBe(rotatedFeedKey);
        expect(desktopManager.state.friends['bob@example.com']).toBeUndefined();
    });

    test('should enforce 1,000 seen cap, 14-day forced TTL, 250 local meta cap, and separate own forced posts (isSentOnly) from friend forced posts', async () => {
        const manager = new XFriendsSyncManager({ relays: [] });
        await manager.init();

        const now = Date.now();
        // 1. Insert 1,250 seen IDs -> should cap at 1,000 newest
        const manySeenIds = Array.from({ length: 1250 }, (_, i) => String(1850000000000100000n + BigInt(i)));
        for (const id of manySeenIds) {
            manager.mySeenSet.add(id);
        }

        // 2. Insert an expired forced post (20 days old) and a fresh own forced post
        const expiredForcedId = '1850000000000900001';
        const freshOwnForcedId = '1850000000000900002';
        manager.state.myForcedMap[expiredForcedId] = {
            id: expiredForcedId,
            forcedAt: now - (20 * 24 * 60 * 60 * 1000)
        };
        manager.state.myForcedMap[freshOwnForcedId] = {
            id: freshOwnForcedId,
            forcedAt: now - 5000
        };

        // 3. Insert a friend-forced post
        manager.state.friends['alice@example.com'] = {
            email: 'alice@example.com',
            displayName: 'Alice',
            status: 'connected'
        };
        manager.state.friendForcedMap['alice@example.com'] = [
            { id: '1850000000000900003', forcedAt: now - 1000 }
        ];

        // 4. Insert 310 postMetaMap items -> should cap at 250
        for (let i = 0; i < 310; i++) {
            const tid = String(1850000000000200000n + BigInt(i));
            manager.state.postMetaMap[tid] = {
                id: tid,
                screenName: 'user',
                text: `Post ${i}`,
                updatedAt: now - (310 - i) * 1000
            };
        }

        manager.pruneMySeenIds();
        manager.rebuildIndex();

        expect(manager.state.mySeenIds.length).toBe(1000);
        expect(manager.mySeenSet.size).toBe(1000);
        expect(manager.state.myForcedMap[expiredForcedId]).toBeUndefined();
        expect(manager.state.myForcedMap[freshOwnForcedId]).toBeDefined();
        expect(Object.keys(manager.state.postMetaMap).length).toBeLessThanOrEqual(250);

        const timeline = manager.getFriendsTimelineData();
        const friendForcedItem = timeline.timelinePosts.find(p => p.tweetId === '1850000000000900003');
        const ownForcedItem = timeline.timelinePosts.find(p => p.tweetId === freshOwnForcedId);

        expect(friendForcedItem.isForced).toBe(true);
        expect(friendForcedItem.isSentOnly).toBe(false);
        expect(ownForcedItem.isForced).toBe(false);
        expect(ownForcedItem.forcedByMe).toBe(true);
        expect(ownForcedItem.isSentOnly).toBe(true);
    });

    test('should place failing relays (502 onclose or onerror) on exponential cooldown and reuse pooled sockets without socket exhaustion', async () => {
        const connectionAttempts = {
            'wss://dead-502.relay': 0,
            'wss://healthy.relay': 0
        };

        const manager = new XFriendsSyncManager({
            relays: ['wss://dead-502.relay', 'wss://healthy.relay'],
            webSocketFactory: (url) => {
                connectionAttempts[url] = (connectionAttempts[url] || 0) + 1;
                if (url === 'wss://dead-502.relay') {
                    // Simulate 502 handshake rejection where browser fires onclose before onopen
                    const deadWs = {
                        readyState: 0,
                        onopen: null,
                        onmessage: null,
                        onerror: null,
                        onclose: null,
                        send: jest.fn(),
                        close() {
                            deadWs.readyState = 3;
                        }
                    };
                    setTimeout(() => {
                        deadWs.readyState = 3;
                        if (deadWs.onclose) deadWs.onclose();
                    }, 2);
                    return deadWs;
                }
                return relayHub.createSocket();
            }
        });

        await manager.setIdentity('alice@example.com', 'Alice');
        // First sync (triggered by setIdentity) attempts both relays; dead-502 fails and enters cooldown, healthy opens and stays pooled
        expect(connectionAttempts['wss://dead-502.relay']).toBe(1);
        expect(connectionAttempts['wss://healthy.relay']).toBe(1);
        expect(manager.relayFailureCounts.get('wss://dead-502.relay')).toBe(1);
        expect(manager.relayCooldownUntil.get('wss://dead-502.relay')).toBeGreaterThan(Date.now());

        // Subsequent syncs should skip dead-502 (during cooldown) AND reuse the open healthy socket
        await manager.syncWithRelays();
        await manager.syncWithRelays();
        expect(connectionAttempts['wss://dead-502.relay']).toBe(1);
        expect(connectionAttempts['wss://healthy.relay']).toBe(1);

        // Clean up pooled socket and verify handlers are detached
        const pooledEntry = manager.wsPool.get('wss://healthy.relay');
        expect(pooledEntry).toBeDefined();
        const rawWs = pooledEntry.ws;
        manager.closeRelayEntry(pooledEntry);
        expect(rawWs.onopen).toBeNull();
        expect(rawWs.onmessage).toBeNull();
        expect(rawWs.onerror).toBeNull();
        expect(rawWs.onclose).toBeNull();
    });

    test('should retry transient 502s via NIP-11 HTTP preflight before opening WebSocket, suppress WebSocket creation on persistent 502, and persist cooldown across service worker restarts', async () => {
        let primalHttpCalls = 0;
        let primalWsCalls = 0;
        let nosWsCalls = 0;

        // Scenario A: relay.primal.net returns transient 502 once, then recovers with 200 OK on retry
        const transientManager = new XFriendsSyncManager({
            relays: ['wss://relay.primal.net'],
            enableNip11Preflight: true,
            preflightMaxRetries: 2,
            preflightRetryDelayMs: 5,
            batchMaxRetries: 0,
            fetchFn: async (url) => {
                if (url === 'https://relay.primal.net') {
                    primalHttpCalls++;
                    if (primalHttpCalls === 1) {
                        return { ok: false, status: 502 };
                    }
                    return { ok: true, status: 200 };
                }
                return { ok: true, status: 200 };
            },
            webSocketFactory: () => {
                primalWsCalls++;
                return relayHub.createSocket();
            }
        });

        await transientManager.setIdentity('alice@example.com', 'Alice');
        expect(primalHttpCalls).toBe(2); // Initial 502 + 1 successful retry
        expect(primalWsCalls).toBe(1);   // WebSocket only opened AFTER 502 cleared

        // Scenario B: relay.primal.net stays down with 502 across all retries -> WebSocket NEVER opened (no chrome://extensions 502 error!)
        storageMap.clear();
        let persistentHttpCalls = 0;
        let persistentPrimalWsCalls = 0;

        const firstWorker = new XFriendsSyncManager({
            relays: ['wss://relay.primal.net', 'wss://nos.lol'],
            enableNip11Preflight: true,
            preflightMaxRetries: 2,
            preflightRetryDelayMs: 5,
            fetchFn: async (url) => {
                if (url === 'https://relay.primal.net') {
                    persistentHttpCalls++;
                    return { ok: false, status: 502 };
                }
                return { ok: true, status: 200 };
            },
            webSocketFactory: (url) => {
                if (url === 'wss://relay.primal.net') persistentPrimalWsCalls++;
                if (url === 'wss://nos.lol') nosWsCalls++;
                return relayHub.createSocket();
            }
        });

        await firstWorker.setIdentity('alice@example.com', 'Alice');
        expect(persistentHttpCalls).toBe(3); // 1 initial + 2 retries
        expect(persistentPrimalWsCalls).toBe(0); // Never called new WebSocket on 502 relay!
        expect(nosWsCalls).toBe(1);
        expect(firstWorker.relayCooldownUntil.get('wss://relay.primal.net')).toBeGreaterThan(Date.now());

        // Simulate MV3 Service Worker termination and fresh wakeup using persisted chrome.storage.local state
        let secondWorkerPrimalHttpCalls = 0;
        const restartedWorker = new XFriendsSyncManager({
            relays: ['wss://relay.primal.net', 'wss://nos.lol'],
            enableNip11Preflight: true,
            preflightMaxRetries: 2,
            preflightRetryDelayMs: 5,
            fetchFn: async (url) => {
                if (url === 'https://relay.primal.net') {
                    secondWorkerPrimalHttpCalls++;
                    return { ok: false, status: 502 };
                }
                return { ok: true, status: 200 };
            },
            webSocketFactory: () => relayHub.createSocket()
        });

        await restartedWorker.syncWithRelays();
        expect(secondWorkerPrimalHttpCalls).toBe(0); // Cooldown survived service worker restart!
        expect(restartedWorker.relayFailureCounts.get('wss://relay.primal.net')).toBe(1);
    });

    test('should automatically retry batch when all relays fail transiently and preserve hasUnpublishedSeen when completely offline', async () => {
        let attempts = 0;
        const flakyManager = new XFriendsSyncManager({
            relays: ['wss://flaky.relay'],
            batchMaxRetries: 1,
            batchRetryDelayMs: 5,
            webSocketFactory: () => {
                attempts++;
                if (attempts === 1) {
                    const deadWs = {
                        readyState: 0,
                        onopen: null,
                        onmessage: null,
                        onerror: null,
                        onclose: null,
                        send: jest.fn(),
                        close() { deadWs.readyState = 3; }
                    };
                    setTimeout(() => {
                        deadWs.readyState = 3;
                        if (deadWs.onclose) deadWs.onclose();
                    }, 2);
                    return deadWs;
                }
                return relayHub.createSocket();
            }
        });

        await flakyManager.init();
        flakyManager.state.identity = {
            email: 'alice@example.com',
            displayName: 'Alice',
            passphrase: '',
            privKeyHex: '1'.repeat(64),
            pubkeyHex: '2'.repeat(64),
            seenFeedKeyHex: '3'.repeat(64),
            identityCreatedAt: Date.now()
        };
        await flakyManager.markTweetsSeen(['1850000000000000999']);
        const publishedOk = await flakyManager.publishMySeenSnapshot();

        expect(publishedOk).toBe(true);
        expect(attempts).toBe(2); // Failed attempt 1 -> retried attempt 2 and succeeded
        expect(flakyManager.state.hasUnpublishedSeen).toBe(false);

        // Now test total offline outage across all retries -> preserves hasUnpublishedSeen = true
        const offlineManager = new XFriendsSyncManager({
            relays: ['wss://offline.relay'],
            batchMaxRetries: 1,
            batchRetryDelayMs: 5,
            webSocketFactory: () => {
                const deadWs = {
                    readyState: 0,
                    onopen: null,
                    onmessage: null,
                    onerror: null,
                    onclose: null,
                    send: jest.fn(),
                    close() { deadWs.readyState = 3; }
                };
                setTimeout(() => {
                    deadWs.readyState = 3;
                    if (deadWs.onclose) deadWs.onclose();
                }, 2);
                return deadWs;
            }
        });

        await offlineManager.init();
        offlineManager.state.identity = flakyManager.state.identity;
        await offlineManager.markTweetsSeen(['1850000000000000888']);
        const offlineResult = await offlineManager.publishMySeenSnapshot();

        expect(offlineResult).toBe(false);
        expect(offlineManager.state.hasUnpublishedSeen).toBe(true);
    });

    test('dismissForcedTweet should support batch array of tweet IDs, broadcast X_FRIENDS_DISMISS_UPDATED to all open tabs, and update timeline state', async () => {
        const testTabs = [{ id: 101 }, { id: 202 }];
        global.chrome.tabs.query = jest.fn((q, cb) => cb && cb(testTabs));
        global.chrome.tabs.sendMessage = jest.fn().mockResolvedValue({});

        const manager = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket()
        });
        await manager.setIdentity('charlie@example.com', 'Charlie');

        // Set up incoming forced tweets in manager's cache
        manager.state.cachedForcedTweets = [
            {
                tweetId: '1850000000000001001',
                senderPubkey: 'alicepubkey',
                senderEmail: 'alice@example.com',
                forcedBy: ['Alice'],
                meta: { text: 'Forced tweet 1' }
            },
            {
                tweetId: '1850000000000001002',
                senderPubkey: 'alicepubkey',
                senderEmail: 'alice@example.com',
                forcedBy: ['Alice'],
                meta: { text: 'Forced tweet 2' }
            },
            {
                tweetId: '1850000000000001003',
                senderPubkey: 'alicepubkey',
                senderEmail: 'alice@example.com',
                forcedBy: ['Alice'],
                meta: { text: 'Forced tweet 3' }
            }
        ];
        manager.tweetToForcedByMap.set('1850000000000001001', [{ label: 'Alice', email: 'alice@example.com' }]);
        manager.tweetToForcedByMap.set('1850000000000001002', [{ label: 'Alice', email: 'alice@example.com' }]);
        manager.tweetToForcedByMap.set('1850000000000001003', [{ label: 'Alice', email: 'alice@example.com' }]);

        // Before dismiss: 3 unseen forced posts in getFriendsTimelineData
        const initialTimeline = manager.getFriendsTimelineData();
        expect(initialTimeline.unseenForcedPosts.length).toBe(3);

        // 1. Single dismiss via dismissForcedTweet('1850000000000001001')
        const singleDismissRes = await manager.dismissForcedTweet('1850000000000001001');
        expect(singleDismissRes.dismissed).toBe(true);
        expect(singleDismissRes.tweetId).toBe('1850000000000001001');
        expect(manager.dismissedForcedSet.has('1850000000000001001')).toBe(true);
        expect(manager.mySeenSet.has('1850000000000001001')).toBe(true);
        expect(global.chrome.tabs.sendMessage).toHaveBeenCalledWith(101, {
            action: 'X_FRIENDS_DISMISS_UPDATED',
            payload: { tweetIds: ['1850000000000001001'], tweetId: '1850000000000001001' }
        });

        // 2. Batch dismiss via dismissForcedTweet(['1850000000000001002', '1850000000000001003'])
        global.chrome.tabs.sendMessage.mockClear();
        const batchDismissRes = await manager.dismissForcedTweet(['1850000000000001002', '1850000000000001003']);
        expect(batchDismissRes.dismissed).toBe(true);
        expect(batchDismissRes.tweetIds).toEqual(['1850000000000001002', '1850000000000001003']);
        expect(manager.dismissedForcedSet.has('1850000000000001002')).toBe(true);
        expect(manager.dismissedForcedSet.has('1850000000000001003')).toBe(true);
        expect(manager.mySeenSet.has('1850000000000001002')).toBe(true);
        expect(manager.mySeenSet.has('1850000000000001003')).toBe(true);

        // Multi-tab broadcast verified
        expect(global.chrome.tabs.sendMessage).toHaveBeenCalledWith(101, {
            action: 'X_FRIENDS_DISMISS_UPDATED',
            payload: {
                tweetIds: ['1850000000000001002', '1850000000000001003'],
                tweetId: '1850000000000001002'
            }
        });
        expect(global.chrome.tabs.sendMessage).toHaveBeenCalledWith(202, {
            action: 'X_FRIENDS_DISMISS_UPDATED',
            payload: {
                tweetIds: ['1850000000000001002', '1850000000000001003'],
                tweetId: '1850000000000001002'
            }
        });

        // 3. getFriendsTimelineData after dismissal:
        // unseenForcedPosts should now be completely empty (dismissed from unread banner)
        const timelineAfterDismiss = manager.getFriendsTimelineData();
        expect(timelineAfterDismiss.unseenForcedPosts.length).toBe(0);

        // timelinePosts still contains the posts with isForced: true, isSeenByMe: true, isDismissed: true
        expect(timelineAfterDismiss.timelinePosts.length).toBe(3);
        expect(timelineAfterDismiss.timelinePosts[0].isForced).toBe(true);
        expect(timelineAfterDismiss.timelinePosts[0].isSeenByMe).toBe(true);
        expect(timelineAfterDismiss.timelinePosts[0].isDismissed).toBe(true);

        // 4. In-feed status still shows forcedBy badge (user preference: "I do not mind this")
        const status = manager.checkTweetsSyncStatus(['1850000000000001001', '1850000000000001002']);
        expect(status.forcedMap['1850000000000001001']).toEqual(['Alice']);
        expect(status.forcedMap['1850000000000001002']).toEqual(['Alice']);

        // 5. Invalid IDs gracefully return dismissed: false
        const invalidRes = await manager.dismissForcedTweet('');
        expect(invalidRes.dismissed).toBe(false);
        const invalidArrayRes = await manager.dismissForcedTweet(['', 'invalid-id']);
        expect(invalidArrayRes.dismissed).toBe(false);
    });

    test('pruneMySeenIds should preserve dismissedForcedIds and notifiedForcedIds for active friend-forced posts even when >200 or >1000 dismissals exist', async () => {
        const manager = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket()
        });
        await manager.setIdentity('dana@example.com', 'Dana');

        const now = Date.now();
        manager.state.friends['alice@example.com'] = {
            email: 'alice@example.com',
            displayName: 'Alice',
            status: 'connected',
            addedAt: now - 10000
        };

        // Alice has 3 active forced tweets that Dana already dismissed earlier
        const activeForcedIds = ['1850000000000002001', '1850000000000002002', '1850000000000002003'];
        manager.state.friendForcedMap['alice@example.com'] = activeForcedIds.map((id, idx) => ({
            id,
            forcedAt: now - (3 - idx) * 60000
        }));

        for (const id of activeForcedIds) {
            manager.dismissedForcedSet.add(id);
            manager.notifiedForcedSet.add(id);
        }

        // Dana subsequently dismisses 1,100 other older/inactive tweets (well over both 200 and 1,000)
        for (let i = 0; i < 1100; i++) {
            const inactiveId = String(1840000000000000000n + BigInt(i));
            manager.dismissedForcedSet.add(inactiveId);
            manager.notifiedForcedSet.add(inactiveId);
        }

        manager.pruneMySeenIds();
        manager.rebuildIndex();

        // Active friend-forced IDs must NOT be evicted from dismissedForcedSet or notifiedForcedSet
        for (const id of activeForcedIds) {
            expect(manager.dismissedForcedSet.has(id)).toBe(true);
            expect(manager.notifiedForcedSet.has(id)).toBe(true);
        }
        expect(manager.dismissedForcedSet.size).toBe(1000);
        expect(manager.notifiedForcedSet.size).toBe(1000);

        // Timeline must still treat them as dismissed
        const timeline = manager.getFriendsTimelineData();
        expect(timeline.unseenForcedPosts.length).toBe(0);
    });

    test('already-dismissed forced tweets should not reappear when a friend forces a new tweet over Nostr even after >1000 dismissals', async () => {
        const aliceManager = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket()
        });
        const bobManager = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket()
        });

        await aliceManager.setIdentity('alice@example.com', 'Alice');
        await aliceManager.addFriend('bob@example.com');

        storageMap.clear();
        await bobManager.setIdentity('bob@example.com', 'Bob');
        await bobManager.acceptFriend('alice@example.com');
        await aliceManager.syncWithRelays();
        await bobManager.syncWithRelays();

        // Alice forces 2 older tweets
        await aliceManager.forceTweetToFriends('1850000000000003001', { text: 'Old forced 1' });
        await aliceManager.forceTweetToFriends('1850000000000003002', { text: 'Old forced 2' });

        await bobManager.syncWithRelays();
        expect(bobManager.getFriendsTimelineData().unseenForcedPosts.map(p => p.tweetId)).toEqual(
            expect.arrayContaining(['1850000000000003001', '1850000000000003002'])
        );

        // Bob dismisses both old forced tweets, then accumulates 1,100 other dismissals
        await bobManager.dismissForcedTweet(['1850000000000003001', '1850000000000003002']);
        for (let i = 0; i < 1100; i++) {
            bobManager.dismissedForcedSet.add(String(1840000000000000000n + BigInt(i)));
        }
        await bobManager.saveState();

        // Alice forces a brand-new tweet (her Nostr 414x-seen-v1 snapshot still includes 3001 & 3002 + 3003)
        await aliceManager.forceTweetToFriends('1850000000000003003', { text: 'New forced 3' });

        // Bob syncs with relays
        await bobManager.syncWithRelays();

        const unseenIds = bobManager.getFriendsTimelineData().unseenForcedPosts.map(p => p.tweetId);
        expect(unseenIds).toEqual(['1850000000000003003']);
        expect(bobManager.lastSyncNotifications.newForcedPosts.map(p => p.tweetId)).toEqual(['1850000000000003003']);
    });

    test('should support optional after-the-fact force comments, multi-message chronological threads, scoped re-forcing, comment deletion, and unforce cleanup', async () => {
        const aliceManager = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket()
        });
        const bobManager = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket()
        });
        const charlieManager = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket()
        });

        await aliceManager.setIdentity('alice@example.com', 'Alice');
        await aliceManager.addFriend('bob@example.com');

        storageMap.clear();
        await bobManager.setIdentity('bob@example.com', 'Bob');
        await bobManager.acceptFriend('alice@example.com');
        await bobManager.addFriend('charlie@example.com');

        storageMap.clear();
        await charlieManager.setIdentity('charlie@example.com', 'Charlie');
        await charlieManager.acceptFriend('bob@example.com');

        await aliceManager.syncWithRelays();
        await bobManager.syncWithRelays();
        await charlieManager.syncWithRelays();

        const tweetId = '1850000000000004001';
        const now = Date.now();
        jest.spyOn(Date, 'now').mockReturnValue(now);

        // 1. Alice forces tweet right away WITHOUT any comment
        const forceRes = await aliceManager.forceTweetToFriends(tweetId, {
            screenName: 'newsorg',
            authorName: 'News Org',
            text: 'Check out this story'
        });
        expect(forceRes.forced).toBe(true);
        expect(forceRes.comments).toEqual([]);

        await bobManager.syncWithRelays();
        expect(bobManager.getFriendsTimelineData().unseenForcedPosts.map(p => p.tweetId)).toContain(tweetId);
        expect(bobManager.lastSyncNotifications.newForcedPosts).toHaveLength(1);
        expect(bobManager.lastSyncNotifications.newForcedPosts[0].latestComment).toBeNull();

        // Bob dismisses the initial force
        await bobManager.dismissForcedTweet(tweetId);
        expect(bobManager.getFriendsTimelineData().unseenForcedPosts).toHaveLength(0);

        // 2. After the fact, Alice adds an optional comment -> re-forces the tweet back onto Bob's feed and notifies
        Date.now.mockReturnValue(now + 1000);
        const aliceCommentRes = await aliceManager.addForceComment(tweetId, 'Wait look at the second paragraph');
        expect(aliceCommentRes.comments).toHaveLength(1);
        expect(aliceCommentRes.comments[0].isMe).toBe(true);

        await bobManager.syncWithRelays();
        const bobTimelineAfterAliceComment = bobManager.getFriendsTimelineData();
        expect(bobTimelineAfterAliceComment.unseenForcedPosts.map(p => p.tweetId)).toEqual([tweetId]);
        expect(bobTimelineAfterAliceComment.unseenForcedPosts[0].hasUnreadFriendComments).toBe(true);
        expect(bobTimelineAfterAliceComment.unseenForcedPosts[0].comments).toHaveLength(1);
        expect(bobTimelineAfterAliceComment.unseenForcedPosts[0].comments[0].text).toBe('Wait look at the second paragraph');
        expect(bobManager.lastSyncNotifications.newForceComments).toEqual([
            expect.objectContaining({
                tweetId,
                text: 'Wait look at the second paragraph',
                authorName: 'Alice'
            })
        ]);

        // Bob dismisses again, then replies with two back-and-forth comments (without forcing it himself)
        await bobManager.dismissForcedTweet(tweetId);
        expect(bobManager.getFriendsTimelineData().unseenForcedPosts).toHaveLength(0);

        Date.now.mockReturnValue(now + 2000);
        await bobManager.addForceComment(tweetId, 'Whoa good catch!');
        Date.now.mockReturnValue(now + 3000);
        const bobSecondRes = await bobManager.addForceComment(tweetId, 'Did you read the reply too?');
        expect(bobSecondRes.comments.map(c => c.text)).toEqual([
            'Wait look at the second paragraph',
            'Whoa good catch!',
            'Did you read the reply too?'
        ]);

        // 3. Alice syncs: Bob's reply re-surfaces the tweet onto Alice's unseenForcedPosts (even though only Alice forced it)
        await aliceManager.syncWithRelays();
        const aliceTimelineAfterBob = aliceManager.getFriendsTimelineData();
        expect(aliceTimelineAfterBob.unseenForcedPosts.map(p => p.tweetId)).toEqual([tweetId]);
        expect(aliceTimelineAfterBob.unseenForcedPosts[0].hasUnreadFriendComments).toBe(true);
        expect(aliceTimelineAfterBob.unseenForcedPosts[0].comments.map(c => c.text)).toEqual([
            'Wait look at the second paragraph',
            'Whoa good catch!',
            'Did you read the reply too?'
        ]);
        expect(aliceManager.checkTweetsSyncStatus([tweetId]).commentsMap[tweetId]).toHaveLength(3);
        expect(aliceManager.lastSyncNotifications.newForceComments).toHaveLength(2);

        // 4. Scoped visibility: Charlie (friends with Bob only, NOT Alice) must NOT get the tweet forced or commented on
        await charlieManager.syncWithRelays();
        const charlieTimeline = charlieManager.getFriendsTimelineData();
        expect(charlieTimeline.unseenForcedPosts).toHaveLength(0);
        expect(charlieManager.checkTweetsSyncStatus([tweetId]).commentsMap).toEqual({});

        // 5. Bob deletes his first comment -> removed on Alice's sync and tombstoned in Bob's self-sync
        const bobFirstCommentId = bobSecondRes.comments[1].id;
        await bobManager.deleteForceComment(tweetId, bobFirstCommentId);
        await aliceManager.syncWithRelays();
        expect(aliceManager.checkTweetsSyncStatus([tweetId]).commentsMap[tweetId].map(c => c.text)).toEqual([
            'Wait look at the second paragraph',
            'Did you read the reply too?'
        ]);

        // 6. Alice unforces the tweet -> deletes all of Alice's comments on that tweet and removes force from Bob
        await aliceManager.unforceTweet(tweetId);
        expect(aliceManager.state.myForcedCommentsMap[tweetId]).toBeUndefined();
        expect(aliceManager.checkTweetsSyncStatus([tweetId]).commentsMap[tweetId]).toBeUndefined();

        await bobManager.syncWithRelays();
        expect(bobManager.getFriendsTimelineData().unseenForcedPosts).toHaveLength(0);
        expect(bobManager.checkTweetsSyncStatus([tweetId]).commentsMap[tweetId]).toBeUndefined();

        Date.now.mockRestore();
    });

    test('newForcedPosts notification should include latestComment without emitting duplicate newForceComments on initial force+comment sync', async () => {
        const aliceManager = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket()
        });
        const bobManager = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket()
        });

        await aliceManager.setIdentity('alice@example.com', 'Alice');
        await aliceManager.addFriend('bob@example.com');
        storageMap.clear();
        await bobManager.setIdentity('bob@example.com', 'Bob');
        await bobManager.acceptFriend('alice@example.com');
        await aliceManager.syncWithRelays();

        const tweetId = '1850000000000004002';
        await aliceManager.forceTweetToFriends(tweetId, { screenName: 'dev', text: 'Cool post' });
        await aliceManager.addForceComment(tweetId, 'Must read!');

        await bobManager.syncWithRelays();
        expect(bobManager.lastSyncNotifications.newForcedPosts).toHaveLength(1);
        expect(bobManager.lastSyncNotifications.newForcedPosts[0].latestComment).toEqual(
            expect.objectContaining({ text: 'Must read!' })
        );
        expect(bobManager.lastSyncNotifications.newForceComments).toEqual([]);
    });

    test('publishMySeenSnapshot returns false and keeps hasUnpublishedSeen=true when relay responds with OK false rejection', async () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const rejectingManager = new XFriendsSyncManager({
                relays: ['wss://rejecting.relay'],
                batchMaxRetries: 0,
                webSocketFactory: () => {
                    const ws = {
                        readyState: 0,
                        onopen: null,
                        onmessage: null,
                        onerror: null,
                        onclose: null,
                        send(raw) {
                            const msg = JSON.parse(raw);
                            if (msg[0] === 'EVENT') {
                                const ev = msg[1];
                                setTimeout(() => {
                                    if (ws.onmessage) {
                                        ws.onmessage({
                                            data: JSON.stringify(['OK', ev.id, false, 'event too large'])
                                        });
                                    }
                                }, 5);
                            }
                        },
                        close() {
                            ws.readyState = 3;
                        }
                    };
                    setTimeout(() => {
                        ws.readyState = 1;
                        if (ws.onopen) ws.onopen();
                    }, 2);
                    return ws;
                }
            });

            await rejectingManager.init();
            rejectingManager.state.identity = {
                email: 'alice@example.com',
                displayName: 'Alice',
                passphrase: '',
                privKeyHex: '1'.repeat(64),
                pubkeyHex: '2'.repeat(64),
                seenFeedKeyHex: '3'.repeat(64),
                identityCreatedAt: Date.now()
            };
            await rejectingManager.markTweetsSeen(['1850000000000004999']);

            const ok = await rejectingManager.publishMySeenSnapshot();
            expect(ok).toBe(false);
            expect(rejectingManager.state.hasUnpublishedSeen).toBe(true);
        } finally {
            warnSpy.mockRestore();
        }
    });

    test('concurrent init() calls share a single storage read without clobbering state', async () => {
        const recentForcedAt = Date.now();
        const storedState = {
            identity: {
                email: 'alice@example.com',
                displayName: 'Alice',
                passphrase: '',
                privKeyHex: '1'.repeat(64),
                pubkeyHex: '2'.repeat(64),
                seenFeedKeyHex: '3'.repeat(64)
            },
            myForcedMap: {
                '1850000000000005001': { id: '1850000000000005001', forcedAt: recentForcedAt }
            }
        };
        storageMap.set('x_friends_sync_state_v1', storedState);

        let resolveGet;
        global.chrome.storage.local.get = jest.fn(() => new Promise(resolve => {
            resolveGet = resolve;
        }));

        const mgr = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket()
        });

        const p1 = mgr.init();
        const p2 = mgr.init();
        const p3 = mgr.init();

        expect(global.chrome.storage.local.get).toHaveBeenCalledTimes(1);
        resolveGet({ x_friends_sync_state_v1: storedState });
        await Promise.all([p1, p2, p3]);

        expect(mgr.isLoaded).toBe(true);
        expect(mgr.state.myForcedMap['1850000000000005001']).toEqual({
            id: '1850000000000005001',
            forcedAt: recentForcedAt
        });

        // Subsequent init() call after load is a no-op
        await mgr.init();
        expect(global.chrome.storage.local.get).toHaveBeenCalledTimes(1);
    });

    test('hydrateTweets prefers FxTwitter API for multi-video MP4s, sanitizes blob URLs, merges sender videoUrl, and supports forced retry', async () => {
        const recentId = '2135100921264971953';
        const mockFetch = jest.fn(async (url) => {
            if (url.startsWith(`https://api.fxtwitter.com/i/status/${recentId}`)) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        code: 200,
                        tweet: {
                            id: recentId,
                            text: 'Side-by-side clips',
                            created_at: 'Mon Dec 21 19:51:42 +0000 2026',
                            likes: 4710,
                            replies: 180,
                            retweets: 333,
                            views: 222755,
                            author: {
                                screen_name: 'alexalbert__',
                                name: 'Alex Albert',
                                avatar_url: 'https://pbs.twimg.com/profile_images/1/ava_normal.jpg',
                                verification: { verified: true }
                            },
                            media: {
                                all: [
                                    {
                                        type: 'video',
                                        thumbnail_url: 'https://pbs.twimg.com/amplify_video_thumb/2135099992872529920/img/a.jpg',
                                        variants: [
                                            { content_type: 'application/x-mpegURL', bitrate: 0, url: 'https://video.twimg.com/a.m3u8' },
                                            { content_type: 'video/mp4', bitrate: 832000, url: 'https://video.twimg.com/a_low.mp4' },
                                            { content_type: 'video/mp4', bitrate: 10368000, url: 'https://video.twimg.com/a_high.mp4' }
                                        ]
                                    },
                                    {
                                        type: 'video',
                                        thumbnail_url: 'https://pbs.twimg.com/amplify_video_thumb/2135100249622691840/img/b.jpg',
                                        variants: [
                                            { content_type: 'video/mp4', bitrate: 2176000, url: 'https://video.twimg.com/b_high.mp4' }
                                        ]
                                    }
                                ]
                            },
                            quote: {
                                id: '2135000000000000001',
                                text: 'Quoted clip',
                                author: {
                                    screen_name: 'quoted_author',
                                    name: 'Quoted Author',
                                    avatar_url: 'https://pbs.twimg.com/profile_images/2/q_normal.jpg'
                                },
                                media: {
                                    all: [
                                        {
                                            type: 'video',
                                            thumbnail_url: 'https://pbs.twimg.com/amplify_video_thumb/2135000000000000099/img/q.jpg',
                                            variants: [
                                                { content_type: 'video/mp4', bitrate: 2176000, url: 'https://video.twimg.com/q_high.mp4' }
                                            ]
                                        }
                                    ]
                                }
                            }
                        }
                    })
                };
            }
            return { ok: false, status: 403 };
        });

        const manager = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket(),
            fetchFn: mockFetch
        });
        await manager.init();

        // Sanitizer must reject blob: URLs while preserving https:// poster URLs
        const sanitized = manager.sanitizeTweetMeta(recentId, {
            screenName: 'alexalbert__',
            media: [
                {
                    type: 'video',
                    url: 'blob:https://x.com/dead-object-url',
                    posterUrl: 'https://pbs.twimg.com/amplify_video_thumb/2135099992872529920/img/a.jpg',
                    videoUrl: 'blob:https://x.com/dead-object-url'
                }
            ]
        });
        expect(sanitized.media[0]).toEqual({
            type: 'video',
            url: 'https://pbs.twimg.com/amplify_video_thumb/2135099992872529920/img/a.jpg',
            posterUrl: 'https://pbs.twimg.com/amplify_video_thumb/2135099992872529920/img/a.jpg',
            videoUrl: ''
        });

        const res = await manager.hydrateTweets([recentId]);
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(mockFetch.mock.calls[0][0]).toBe(`https://api.fxtwitter.com/i/status/${recentId}`);
        expect(res.hydrated[recentId]).toEqual(expect.objectContaining({
            screenName: 'alexalbert__',
            favoriteCount: 4710,
            replyCount: 180,
            retweetCount: 333,
            viewCount: 222755,
            isHydrated: true,
            hydrationVersion: 4,
            media: [
                expect.objectContaining({
                    type: 'video',
                    videoUrl: 'https://video.twimg.com/a_high.mp4'
                }),
                expect.objectContaining({
                    type: 'video',
                    videoUrl: 'https://video.twimg.com/b_high.mp4'
                })
            ],
            quotedTweet: expect.objectContaining({
                screenName: 'quoted_author',
                media: [
                    expect.objectContaining({
                        type: 'video',
                        videoUrl: 'https://video.twimg.com/q_high.mp4'
                    })
                ]
            })
        }));

        // Forced hydration must bypass hydrationVersion === 4 and failure cooldowns
        mockFetch.mockClear();
        await manager.hydrateTweets([recentId], { force: true });
        expect(mockFetch).toHaveBeenCalledTimes(1);

        // Unhydrated incoming snapshot with a real https videoUrl must backfill poster-only hydrated metadata
        manager.state.postMetaMap['2135100999999999999'] = {
            id: '2135100999999999999',
            screenName: 'posteronly',
            isHydrated: true,
            hydrationVersion: 4,
            media: [
                {
                    type: 'video',
                    url: 'https://pbs.twimg.com/amplify_video_thumb/2135100999999999990/img/p.jpg',
                    posterUrl: 'https://pbs.twimg.com/amplify_video_thumb/2135100999999999990/img/p.jpg',
                    videoUrl: ''
                }
            ]
        };
        const merged = manager.sanitizeTweetMeta('2135100999999999999', {
            screenName: 'posteronly',
            isHydrated: false,
            media: [
                {
                    type: 'video',
                    url: 'https://pbs.twimg.com/amplify_video_thumb/2135100999999999990/img/p.jpg',
                    posterUrl: 'https://pbs.twimg.com/amplify_video_thumb/2135100999999999990/img/p.jpg',
                    videoUrl: 'https://video.twimg.com/backfilled.mp4'
                }
            ]
        });
        expect(merged.media[0].videoUrl).toBe('https://video.twimg.com/backfilled.mp4');

        // Syndication fallback uses computed token instead of hardcoded token=x and logs when all sources fail
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const failFetch = jest.fn(async () => ({ ok: false, status: 403 }));
        const failMgr = new XFriendsSyncManager({
            relays: ['wss://mock.relay'],
            webSocketFactory: () => relayHub.createSocket(),
            fetchFn: failFetch
        });
        await failMgr.init();
        await failMgr.hydrateTweets(['2135100921264971954']);
        expect(failFetch.mock.calls.some(([u]) => u.includes('cdn.syndication.twimg.com/tweet-result') && !u.includes('token=x'))).toBe(true);
        expect(warnSpy).toHaveBeenCalled();
        warnSpy.mockRestore();
    });
});

