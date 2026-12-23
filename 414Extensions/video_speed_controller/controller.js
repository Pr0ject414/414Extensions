const VSC_STORAGE_KEYS = {
  SPEED: 'vsc_speed', // Deprecated, migrable to Global Default
  SITE_SPEEDS: 'vsc_site_speeds',
  GLOBAL_DEFAULT_SPEED: 'vsc_global_default_speed',
  BLACKLIST: 'vsc_blacklist',
  IS_ENABLED: 'vsc_is_enabled',
  VISIBLE: 'isVscModuleVisible',
  GLOBAL_MASTER_SWITCH: 'isGlobalMasterSwitchEnabled',
  SHORTCUTS: 'vsc_shortcuts',
  OPTIONS: 'vsc_options'
};

const DEFAULT_SPEED = 1.0;
const SPEED_STEP = 0.1;
const REWIND_TIME = 10;
const ADVANCE_TIME = 10;

// Helper to check if extension context is valid
function isExtValid() {
  return typeof chrome !== 'undefined' && !!chrome.runtime && !!chrome.runtime.id;
}

// Helper logging
function debugLog(...args) {
    // console.log('[VSC]', ...args);
}

// -----------------------------------------------------------------------------
// CONFIG DEFAULTS
// -----------------------------------------------------------------------------
const DEFAULT_VSC_SHORTCUTS = [
    { id: "toggle", label: "Show/hide controller", key: "v", value: null, valueType: "none" },
    { id: "decrease", label: "Decrease speed", key: "s", value: 0.1, valueType: "number" },
    { id: "increase", label: "Increase speed", key: "d", value: 0.1, valueType: "number" },
    { id: "rewind", label: "Rewind", key: "z", value: 10, valueType: "number" },
    { id: "advance", label: "Advance", key: "x", value: 10, valueType: "number" },
    { id: "reset", label: "Reset speed", key: "r", value: 1.0, valueType: "fixed" },
    { id: "preferred", label: "Preferred speed", key: "g", value: 1.8, valueType: "fixed" }
];

const DEFAULT_VSC_OPTIONS = {
    audio: true,
    rememberSpeed: true,
    hideDefault: false,
    forceLastSaved: false,
    holdSlowDownIfSpedUp: false,
    opacity: 0.3,
    buttonSize: 14,
    keySpeed: 2.0
};

let currentConfig = {
    shortcuts: DEFAULT_VSC_SHORTCUTS,
    options: DEFAULT_VSC_OPTIONS
};

// -----------------------------------------------------------------------------
// BLACKLIST LOGIC
// -----------------------------------------------------------------------------

function checkBlacklistAndInit() {
  if (!isExtValid()) return;
  const hostname = window.location.hostname;
  chrome.storage.local.get([
      VSC_STORAGE_KEYS.BLACKLIST, 
      VSC_STORAGE_KEYS.SHORTCUTS, 
      VSC_STORAGE_KEYS.OPTIONS, 
      VSC_STORAGE_KEYS.SITE_SPEEDS, 
      VSC_STORAGE_KEYS.GLOBAL_DEFAULT_SPEED,
      VSC_STORAGE_KEYS.SPEED, // For migration
      VSC_STORAGE_KEYS.IS_ENABLED, 
      VSC_STORAGE_KEYS.VISIBLE,
      VSC_STORAGE_KEYS.GLOBAL_MASTER_SWITCH
  ], (result) => {
    if (chrome.runtime.lastError) return;
    // 0. Master Switch & Visibility Check
    if (result[VSC_STORAGE_KEYS.GLOBAL_MASTER_SWITCH] === false || result[VSC_STORAGE_KEYS.IS_ENABLED] === false || result[VSC_STORAGE_KEYS.VISIBLE] === false) {
        debugLog('VSC is disabled globally or hidden.');
        isGloballyDisabled = true;
        deinit(); // Ensure cleanup if it was running
        return;
    }
    isGloballyDisabled = false;

    // 1. Blacklist Check
    const blacklist = result[VSC_STORAGE_KEYS.BLACKLIST] || '';
    const lines = blacklist.split('\n');
    for (const line of lines) {
      const pattern = line.trim();
      if (!pattern) continue;
      try {
        let regex;
        if (pattern.startsWith('/') && pattern.lastIndexOf('/') > 0) {
            const lastSlash = pattern.lastIndexOf('/');
            const flags = pattern.substring(lastSlash + 1);
            const source = pattern.substring(1, lastSlash);
            regex = new RegExp(source, flags);
            if (regex.test(hostname)) return;
        } else {
            if (hostname.includes(pattern)) return;
        }
      } catch (e) {
        console.error('Error parsing blacklist pattern:', pattern, e);
      }
    }

    // 2. Load Config
    if (result[VSC_STORAGE_KEYS.SHORTCUTS]) currentConfig.shortcuts = result[VSC_STORAGE_KEYS.SHORTCUTS];       
    if (result[VSC_STORAGE_KEYS.OPTIONS]) currentConfig.options = result[VSC_STORAGE_KEYS.OPTIONS];

    // 3. Migration & Speed Loading
    let siteSpeeds = result[VSC_STORAGE_KEYS.SITE_SPEEDS] || {};
    let globalDefault = result[VSC_STORAGE_KEYS.GLOBAL_DEFAULT_SPEED];
    let oldGlobal = result[VSC_STORAGE_KEYS.SPEED];

    // Migrate oldGlobal to globalDefault if it exists and default doesn't
    if (oldGlobal !== undefined && globalDefault === undefined) {
        globalDefault = oldGlobal;
        if (isExtValid()) {
            chrome.storage.local.set({ [VSC_STORAGE_KEYS.GLOBAL_DEFAULT_SPEED]: globalDefault });
        }
        // Optional: chrome.storage.local.remove(VSC_STORAGE_KEYS.SPEED);
    }

    let savedSpeed = DEFAULT_SPEED; // 1.0

    if (currentConfig.options.rememberSpeed) {
        // Priority 1: Site specific
        if (siteSpeeds[hostname] !== undefined) {
            savedSpeed = siteSpeeds[hostname];
        } 
        // Priority 2: Global Default
        else if (globalDefault !== undefined) {
            savedSpeed = globalDefault;
        }

        if (typeof savedSpeed !== 'number') savedSpeed = DEFAULT_SPEED;
    }

    init(savedSpeed);
  });
}

// -----------------------------------------------------------------------------
// INITIALIZATION
// -----------------------------------------------------------------------------

// Module-level references for cleanup
let pageObserver = null;
let isInitialized = false;
let isGloballyDisabled = true; // Default to true until checked
const activeHosts = new Set();
const attachedVideos = new Set();

// Track target speeds for enforcement
const videoTargetSpeeds = new WeakMap();
// Track overlay speed display elements per video
const videoValueDisplays = new WeakMap();
// Track anchors for invisible players
const videoAnchors = new WeakMap();
// Track override state per video
const videoOverrideState = new WeakMap(); // { active: bool, originalSpeed: number, overrideSpeed: number|null }

function syncVideoSpeedDisplay(video) {
    if (!video) return;
    const display = videoValueDisplays.get(video);
    if (!display) return;
    const rate = Number(video.playbackRate);
    if (!Number.isFinite(rate)) return;
    const formatted = rate.toFixed(1);
    if (display.textContent !== formatted) {
        display.textContent = formatted;
    }
}
// Track live stream detection state per video
const videoLiveState = new WeakMap();

const LIVE_EDGE_THRESHOLD_SEC = 8;
const LIVE_GROWTH_MIN_DELTA_SEC = 0.5;
const LIVE_CHECK_INTERVAL_MS = 1000;

function getOrCreateVideoLiveState(video) {
    let state = videoLiveState.get(video);
    if (!state) {
        state = {
            hasCheckedOnLoad: false,
            hasResetForCurrentLive: false,
            lastSeekableEnd: NaN,
            lastDuration: NaN,
            isGrowingWindow: false,
            wasBehindLive: false,
            lastCheckMs: 0
        };
        videoLiveState.set(video, state);
    }
    return state;
}

function resetVideoLiveState(video) {
    if (!video) return;
    videoLiveState.set(video, {
        hasCheckedOnLoad: false,
        hasResetForCurrentLive: false,
        lastSeekableEnd: NaN,
        lastDuration: NaN,
        isGrowingWindow: false,
        wasBehindLive: false,
        lastCheckMs: 0
    });
}

function isYouTubeHost() {
    const host = String((typeof window !== 'undefined' && window.location && window.location.hostname) || '').toLowerCase();
    return host === 'youtube.com' || host.endsWith('.youtube.com');
}

function isElementVisiblyRendered(el, stopAt = null) {
    let curr = el;
    while (curr && curr !== stopAt && curr !== document.body && curr !== document.documentElement) {
        if (curr.nodeType === 1) {
            if (curr.hasAttribute('hidden') || curr.getAttribute('aria-hidden') === 'true') return false;
            if (curr.style && (curr.style.display === 'none' || curr.style.visibility === 'hidden' || curr.style.opacity === '0')) return false;
            if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
                try {
                    const st = window.getComputedStyle(curr);
                    if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
                } catch (e) {}
            }
        }
        curr = curr.parentElement || (curr.parentNode && curr.parentNode.host);
    }
    return true;
}

function getYouTubeLiveState(video) {
    if (!isYouTubeHost() || !video || video.nodeName !== 'VIDEO') return null;
    const scope = (typeof video.closest === 'function' && video.closest('.html5-video-player')) || document;
    if (!scope || typeof scope.querySelector !== 'function') return null;

    const pathname = String((typeof window !== 'undefined' && window.location && window.location.pathname) || '');
    if (pathname.startsWith('/clip/')) {
        return { isLive: false, isAtLiveEdge: false, source: 'youtube-clip' };
    }

    const timeDisplay = scope.querySelector('.ytp-time-display.ytp-live');
    if (!timeDisplay) {
        return { isLive: false, isAtLiveEdge: false, source: null };
    }

    const liveBadge = timeDisplay.querySelector('.ytp-live-badge');
    const isAtLiveEdge = Boolean(
        liveBadge && (
            (liveBadge.classList && liveBadge.classList.contains('ytp-live-badge-is-livehead')) ||
            liveBadge.disabled === true
        )
    );
    return { isLive: true, isAtLiveEdge, source: 'youtube' };
}

function getMediaRangeEnd(ranges) {
    if (!ranges || typeof ranges.length !== 'number' || ranges.length <= 0 || typeof ranges.end !== 'function') {
        return NaN;
    }
    try {
        return ranges.end(ranges.length - 1);
    } catch (e) {
        return NaN;
    }
}

function updateLiveWindowTracking(video, state) {
    if (!video || !state) return { duration: NaN, seekEnd: NaN, bufferedEnd: NaN };
    const duration = typeof video.duration === 'number' ? video.duration : NaN;
    const seekEnd = getMediaRangeEnd(video.seekable);
    const bufferedEnd = getMediaRangeEnd(video.buffered);

    if (
        Number.isFinite(seekEnd) &&
        Number.isFinite(state.lastSeekableEnd) &&
        (seekEnd - state.lastSeekableEnd) >= LIVE_GROWTH_MIN_DELTA_SEC
    ) {
        state.isGrowingWindow = true;
    }
    if (
        Number.isFinite(duration) &&
        Number.isFinite(state.lastDuration) &&
        (duration - state.lastDuration) >= LIVE_GROWTH_MIN_DELTA_SEC
    ) {
        state.isGrowingWindow = true;
    }

    if (Number.isFinite(seekEnd)) state.lastSeekableEnd = seekEnd;
    if (Number.isFinite(duration)) state.lastDuration = duration;

    return { duration, seekEnd, bufferedEnd };
}

function getLiveStreamState(video) {
    if (!video) {
        return { isLive: false, isAtLiveEdge: false, source: null };
    }

    const ytState = getYouTubeLiveState(video);
    if (ytState && (ytState.isLive || ytState.source === 'youtube-clip')) {
        return ytState;
    }

    const state = getOrCreateVideoLiveState(video);
    const duration = typeof video.duration === 'number' ? video.duration : NaN;
    const seekEnd = getMediaRangeEnd(video.seekable);
    const bufferedEnd = getMediaRangeEnd(video.buffered);
    const currentTime = typeof video.currentTime === 'number' ? video.currentTime : 0;

    if (duration === Infinity) {
        let isAtLiveEdge = true;
        if (Number.isFinite(seekEnd)) {
            isAtLiveEdge = (seekEnd - currentTime) <= LIVE_EDGE_THRESHOLD_SEC;
        } else if (Number.isFinite(bufferedEnd)) {
            isAtLiveEdge = (bufferedEnd - currentTime) <= LIVE_EDGE_THRESHOLD_SEC;
        }
        return { isLive: true, isAtLiveEdge, source: 'duration-infinity' };
    }

    if (state.isGrowingWindow) {
        const isAtLiveEdge = Number.isFinite(seekEnd)
            ? (seekEnd - currentTime) <= LIVE_EDGE_THRESHOLD_SEC
            : false;
        return { isLive: true, isAtLiveEdge, source: 'growing-seekable' };
    }

    return { isLive: false, isAtLiveEdge: false, source: null };
}

function applyLiveSpeedReset(video) {
    if (!video) return false;
    const overrideState = videoOverrideState.get(video);
    if (overrideState && overrideState.active) return false;

    const needsRateUpdate = Math.abs(video.playbackRate - DEFAULT_SPEED) > 0.01;
    videoTargetSpeeds.set(video, DEFAULT_SPEED);
    if (needsRateUpdate) {
        video.playbackRate = DEFAULT_SPEED;
        syncVideoSpeedDisplay(video);
        return true;
    }
    syncVideoSpeedDisplay(video);
    return false;
}

function evaluateLiveStreamAutoReset(video, isNewLoad = false) {
    if (!video) {
        return { applied: false, liveState: { isLive: false, isAtLiveEdge: false, source: null } };
    }
    const state = getOrCreateVideoLiveState(video);
    updateLiveWindowTracking(video, state);
    const liveState = getLiveStreamState(video);

    if (!liveState.isLive) {
        state.wasBehindLive = false;
        return { applied: false, liveState };
    }

    if (liveState.isAtLiveEdge) {
        const shouldResetOnOpen = !state.hasResetForCurrentLive && (isNewLoad || !state.hasCheckedOnLoad);
        const shouldResetOnCatchUp = state.wasBehindLive && video.playbackRate > DEFAULT_SPEED;
        if (shouldResetOnOpen || shouldResetOnCatchUp) {
            const applied = applyLiveSpeedReset(video);
            state.hasResetForCurrentLive = true;
            state.hasCheckedOnLoad = true;
            state.wasBehindLive = false;
            return { applied, liveState };
        }
        state.hasCheckedOnLoad = true;
        state.wasBehindLive = false;
        return { applied: false, liveState };
    }

    state.hasCheckedOnLoad = true;
    state.wasBehindLive = true;
    return { applied: false, liveState };
}

// Monitor Storage for Visibility/Enable changes
if (isExtValid()) {
    chrome.storage.onChanged.addListener((changes, namespace) => {
        if (namespace !== 'local') return;
        if (!isExtValid()) return;

        const isEnabled = changes[VSC_STORAGE_KEYS.IS_ENABLED];
        const isVisible = changes[VSC_STORAGE_KEYS.VISIBLE];

        if (isEnabled || isVisible) {
            // Re-evaluate state
            chrome.storage.local.get([VSC_STORAGE_KEYS.IS_ENABLED, VSC_STORAGE_KEYS.VISIBLE], (result) => {
                 if (chrome.runtime.lastError) return;
                 const disabled = result[VSC_STORAGE_KEYS.IS_ENABLED] === false || result[VSC_STORAGE_KEYS.VISIBLE] === false;
                 if (disabled !== isGloballyDisabled) {
                     isGloballyDisabled = disabled;
                     if (isGloballyDisabled) {
                         deinit();
                     } else {
                         checkBlacklistAndInit();
                     }
                 }
            });
        }
    });
}

// Named Handlers for removal
const handleMouseEnter = (e) => {
      const target = e.target;
      const isAudio = target.nodeName === 'AUDIO';
      const isVideo = target.nodeName === 'VIDEO';
      if ((isVideo) || (isAudio && currentConfig.options.audio)) {
          attachController(target, currentConfig.options.rememberSpeed ? undefined : 1.0); // Simple pass, logic inside handles storage check
      }
};

const handleGlobalKeyDownInternal = (e) => handleKeyDown(e); // Alias to existing function

let lastViewportActivityMs = 0;
const activeSyncWakeCallbacks = new Set();
let isSuppressedByParentFrame = false;
const suppressedIframeState = new WeakMap();
let cachedFullFrameState = null;
let overlayEpoch = 0;
let videoResizeObserver = null;

function ensureVideoResizeObserver() {
    if (videoResizeObserver || typeof ResizeObserver !== 'function') return videoResizeObserver;
    try {
        videoResizeObserver = new ResizeObserver(() => {
            if (isGloballyDisabled || !isInitialized) return;
            invalidateFullFrameCache();
            handleViewportActivity();
        });
    } catch (e) {
        videoResizeObserver = null;
    }
    return videoResizeObserver;
}

function invalidateFullFrameCache() {
    cachedFullFrameState = null;
    overlayEpoch++;
}

function handleViewportActivity() {
    lastViewportActivityMs = Date.now();
    activeSyncWakeCallbacks.forEach(wake => wake());
}

function handleFullscreenChange() {
    invalidateFullFrameCache();
    handleViewportActivity();
}

function handleWindowResizeForVsc() {
    invalidateFullFrameCache();
    handleViewportActivity();
}

function init(savedSpeed) {
  if (isInitialized) return;
  isInitialized = true;
  debugLog('Initializing Video Speed Controller', currentConfig);

  // Observer
  observeVideos(savedSpeed);

  // Mouse Enter
  document.addEventListener('mouseenter', handleMouseEnter, true);

  // Keyboard
  document.addEventListener('keydown', handleGlobalKeyDownInternal);

  // Passive scroll/resize & fullscreen activity wake for adaptive position sync
  window.addEventListener('scroll', handleViewportActivity, { capture: true, passive: true });
  window.addEventListener('resize', handleWindowResizeForVsc, { passive: true });
  document.addEventListener('fullscreenchange', handleFullscreenChange);
  document.addEventListener('webkitfullscreenchange', handleFullscreenChange);
}

function deinit() {
    if (!isInitialized) return;
    isInitialized = false;
    debugLog('De-initializing VSC');

    // Disconnect Observer
    if (pageObserver) {
        pageObserver.disconnect();
        pageObserver = null;
    }

    // Remove Global Listeners
    document.removeEventListener('mouseenter', handleMouseEnter, true);
    document.removeEventListener('keydown', handleGlobalKeyDownInternal);
    window.removeEventListener('scroll', handleViewportActivity, { capture: true });
    window.removeEventListener('resize', handleWindowResizeForVsc);
    document.removeEventListener('fullscreenchange', handleFullscreenChange);
    document.removeEventListener('webkitfullscreenchange', handleFullscreenChange);
    activeSyncWakeCallbacks.clear();
    isSuppressedByParentFrame = false;
    if (videoResizeObserver && typeof videoResizeObserver.disconnect === 'function') {
        videoResizeObserver.disconnect();
    }
    videoResizeObserver = null;
    invalidateFullFrameCache();

    // Remove UI from all videos
    activeHosts.forEach(el => el.remove());
    activeHosts.clear();
    activeClickedVideo = null;
    spaceTargetVideo = null;
    spaceBridgedWindows = null;
    userClickedOutsideVideo = false;

    // Clear Dataset attached flag so we can re-attach later
    attachedVideos.forEach(v => {
        delete v.dataset.vscAttached;
    });
    attachedVideos.clear();
}

function observeVideos(initialSpeed) {
  pageObserver = new MutationObserver((mutations) => {
    invalidateFullFrameCache();
    mutations.forEach((mutation) => {
      mutation.addedNodes.forEach((node) => {
        if (node.nodeType !== 1) return;

        const isAudio = node.nodeName === 'AUDIO';
        const isVideo = node.nodeName === 'VIDEO';

        if (isVideo || (isAudio && currentConfig.options.audio)) {
          attachController(node, initialSpeed);
        } else {
             const selector = currentConfig.options.audio ? 'video, audio' : 'video';
             const media = node.querySelectorAll ? node.querySelectorAll(selector) : [];
             media.forEach(v => attachController(v, initialSpeed));
        }
      });
    });
  });

  const observeTarget = document.body || document.documentElement;
  if (observeTarget) {
      pageObserver.observe(observeTarget, { childList: true, subtree: true });
  }
  // Initial scan
  const selector = currentConfig.options.audio ? 'video, audio' : 'video';
  document.querySelectorAll(selector).forEach(v => attachController(v, initialSpeed));
}

// -----------------------------------------------------------------------------
// CONTROLLER UI
// -----------------------------------------------------------------------------

// -----------------------------------------------------------------------------
// DRAG LOGIC
// -----------------------------------------------------------------------------
let isDragging = false;
let dragOffset = { x: 0, y: 0 };
let dragStart = { x: 0, y: 0 };
let initialDragOffset = { x: 0, y: 0 };

function onMouseDown(e) {
    if (e.button !== 0 || e.target.tagName === 'BUTTON') return;
    isDragging = true;
    dragStart = { x: e.clientX, y: e.clientY };
    initialDragOffset = { ...dragOffset };
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
    e.preventDefault();
}

function onMouseMove(e) {
    if (!isDragging) return;
    const dx = e.clientX - dragStart.x;
    const dy = e.clientY - dragStart.y;
    dragOffset = {
        x: initialDragOffset.x + dx,
        y: initialDragOffset.y + dy
    };
}

function onMouseUp() {
    isDragging = false;
    document.removeEventListener('mousemove', onMouseMove);
    document.removeEventListener('mouseup', onMouseUp);
}

// Global Interaction Tracking (to guess triggers)
let lastInteraction = { element: null, time: 0 };
document.addEventListener('mousedown', (e) => {
    // Find closest interactive element
    const target = e.target.closest('button, [role="button"], a, div') || e.target;
    lastInteraction = { element: target, time: Date.now() };
}, true);

/**
 * Checks whether `node` equals or lies inside `ancestor` across composed Shadow DOM boundaries.
 * @param {Node} ancestor
 * @param {Node} node
 * @returns {boolean}
 */
function isNodeInsideComposed(ancestor, node) {
    if (!ancestor || !node) return false;
    if (ancestor === node) return true;
    if (typeof ancestor.contains === 'function' && ancestor.contains(node)) {
        return true;
    }
    let curr = node.parentElement || (node.parentNode && node.parentNode.host) || null;
    while (curr) {
        if (curr === ancestor) return true;
        curr = curr.parentElement || (curr.parentNode && curr.parentNode.host) || null;
    }
    return false;
}

/**
 * Safely checks whether an element is an active CSS top-layer modal (`:modal`).
 * @param {Element} el
 * @returns {boolean}
 */
function isTopLayerModalElement(el) {
    if (!el || el.nodeType !== 1 || typeof el.matches !== 'function') return false;
    try {
        return el.matches(':modal');
    } catch (e) {
        return false;
    }
}

function hasActiveCssEffect(val) {
    if (!val || typeof val !== 'string') return false;
    const trimmed = val.trim().toLowerCase();
    return trimmed !== '' && trimmed !== 'none';
}

function createsFixedContainingBlock(style) {
    if (!style) return false;
    if (
        hasActiveCssEffect(style.transform) ||
        hasActiveCssEffect(style.translate) ||
        hasActiveCssEffect(style.scale) ||
        hasActiveCssEffect(style.rotate) ||
        hasActiveCssEffect(style.perspective) ||
        hasActiveCssEffect(style.filter) ||
        hasActiveCssEffect(style.backdropFilter) ||
        hasActiveCssEffect(style.webkitBackdropFilter)
    ) {
        return true;
    }
    if (typeof style.contain === 'string' && /\b(paint|layout|strict|content)\b/i.test(style.contain)) {
        return true;
    }
    if (typeof style.willChange === 'string') {
        const wc = style.willChange.trim().toLowerCase();
        if (wc && wc !== 'auto' && /\b(transform|perspective|filter|backdrop-filter|translate|scale|rotate)\b/.test(wc)) {
            return true;
        }
    }
    if (style.contentVisibility === 'auto' || style.contentVisibility === 'hidden') {
        return true;
    }
    return false;
}

function getFixedContainingBlockOffset(hostParent, fsElement) {
    if (!hostParent || hostParent === document.body || hostParent === document.documentElement) {
        return { top: 0, left: 0 };
    }
    let curr = hostParent;
    while (curr && curr !== document.body && curr !== document.documentElement) {
        if (curr.nodeType === 1 && typeof window.getComputedStyle === 'function') {
            const st = window.getComputedStyle(curr);
            if (createsFixedContainingBlock(st) && typeof curr.getBoundingClientRect === 'function') {
                const cbRect = curr.getBoundingClientRect();
                return { top: cbRect.top || 0, left: cbRect.left || 0 };
            }
        }
        if ((fsElement && curr === fsElement) || isTopLayerModalElement(curr)) {
            break;
        }
        curr = curr.parentElement || (curr.parentNode && curr.parentNode.host);
    }
    return { top: 0, left: 0 };
}

/**
 * Computes visibility status and visible intersection bounds for a DOM element.
 * @param {HTMLElement} el 
 * @param {boolean} [useFastCache=false] - Whether to reuse cached clipping ancestors during high-frequency rAF loops
 * @returns {{ isVisible: boolean, visibleTop: number, visibleLeft: number, visibleBottom: number, visibleRight: number }}
 */
function getElementVisibilityInfo(el, useFastCache = false, precomputedRect = null) {
    const defaultInfo = { isVisible: false, visibleTop: 0, visibleLeft: 0, visibleBottom: 0, visibleRight: 0 };
    if (!el || !el.isConnected) return defaultInfo;

    // 1. Fast geometry & viewport bounds pre-check before any expensive style/ancestor work
    const rect = precomputedRect || el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return defaultInfo;

    const viewportWidth = window.innerWidth || document.documentElement.clientWidth;
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight;

    if (rect.bottom <= 0 || rect.top >= viewportHeight || rect.right <= 0 || rect.left >= viewportWidth) {
        return defaultInfo;
    }

    // 2. CSS check: checkVisibility API or fallback style checks
    if (typeof el.checkVisibility === 'function') {
        if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
            return defaultInfo;
        }
    } else {
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') {
            return defaultInfo;
        }
    }

    let visibleTop = Math.max(rect.top, 0);
    let visibleBottom = Math.min(rect.bottom, viewportHeight);
    let visibleLeft = Math.max(rect.left, 0);
    let visibleRight = Math.min(rect.right, viewportWidth);

    const fsElement = (typeof document !== 'undefined' && (document.fullscreenElement || document.webkitFullscreenElement)) || null;
    const isInsideNativeFs = Boolean(fsElement && isNodeInsideComposed(fsElement, el));
    const rectW = Math.round(rect.width);
    const rectH = Math.round(rect.height);

    // 3. Ancestor scroll/overflow clipping check (stopping at top-layer / fixed containing block boundaries)
    const now = Date.now();
    let ancestorCache = useFastCache ? el._vscAncestorCache : null;
    const cacheValid = Boolean(
        ancestorCache &&
        (now - ancestorCache.timestamp) <= 1500 &&
        ancestorCache.epoch === overlayEpoch &&
        ancestorCache.fsElement === fsElement &&
        ancestorCache.parentNode === el.parentNode &&
        Math.abs(rectW - ancestorCache.rectWidth) <= 2 &&
        Math.abs(rectH - ancestorCache.rectHeight) <= 2
    );

    if (!cacheValid) {
        const clippingAncestors = [];
        let hiddenByAncestor = false;
        const elStyle = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(el) : null;
        let inFixedPosition = Boolean(elStyle && elStyle.position === 'fixed');
        const elIsTopLayer = Boolean((fsElement && el === fsElement) || isTopLayerModalElement(el));

        if (!elIsTopLayer) {
            let parent = el.parentElement || (el.parentNode && el.parentNode.host);
            while (parent && parent !== document.body && parent !== document.documentElement) {
                const parentStyle = window.getComputedStyle(parent);

                if (
                    parentStyle.display === 'none' ||
                    parentStyle.visibility === 'hidden' ||
                    parentStyle.visibility === 'collapse' ||
                    parentStyle.opacity === '0'
                ) {
                    hiddenByAncestor = true;
                    break;
                }

                const overflowY = parentStyle.overflowY;
                const overflowX = parentStyle.overflowX;
                const isClipping = (
                    overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'hidden' || overflowY === 'clip' ||
                    overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'hidden' || overflowX === 'clip'
                );
                const parentIsFixed = parentStyle.position === 'fixed';

                if (inFixedPosition) {
                    if (createsFixedContainingBlock(parentStyle)) {
                        if (isClipping) {
                            clippingAncestors.push(parent);
                        }
                        inFixedPosition = parentIsFixed;
                    }
                } else {
                    if (isClipping) {
                        clippingAncestors.push(parent);
                    }
                    if (parentIsFixed) {
                        inFixedPosition = true;
                    }
                }

                if ((isInsideNativeFs && parent === fsElement) || isTopLayerModalElement(parent)) {
                    break;
                }

                parent = parent.parentElement || (parent.parentNode && parent.parentNode.host);
            }
        }
        ancestorCache = {
            timestamp: now,
            epoch: overlayEpoch,
            fsElement,
            parentNode: el.parentNode,
            rectWidth: rectW,
            rectHeight: rectH,
            hiddenByAncestor,
            clippingAncestors
        };
        if (useFastCache) {
            el._vscAncestorCache = ancestorCache;
        }
    }

    if (ancestorCache.hiddenByAncestor) {
        return defaultInfo;
    }

    const clippingList = ancestorCache.clippingAncestors;
    for (let i = 0; i < clippingList.length; i++) {
        const parent = clippingList[i];
        if (!parent || !parent.isConnected) continue;
        const parentRect = parent.getBoundingClientRect();
        visibleTop = Math.max(visibleTop, parentRect.top);
        visibleBottom = Math.min(visibleBottom, parentRect.bottom);
        visibleLeft = Math.max(visibleLeft, parentRect.left);
        visibleRight = Math.min(visibleRight, parentRect.right);

        if (visibleBottom - visibleTop < 25 || visibleRight - visibleLeft < 25) {
            return defaultInfo;
        }
    }

    if (visibleBottom - visibleTop < 25 || visibleRight - visibleLeft < 25) {
        return defaultInfo;
    }

    return {
        isVisible: true,
        visibleTop,
        visibleLeft,
        visibleBottom,
        visibleRight
    };
}

function isElementVisibleOnScreen(el) {
    return getElementVisibilityInfo(el).isVisible;
}

function isVideoVisibleOnScreen(video) {
    if (!video || !video.isConnected) return false;
    if (video.nodeName === 'AUDIO') return false;
    return isElementVisibleOnScreen(video);
}

function parseCssBackgroundAlpha(bgColor) {
    if (!bgColor || typeof bgColor !== 'string') return 0;
    const raw = bgColor.trim().toLowerCase();
    if (!raw || raw === 'transparent') return 0;
    const rgbaComma = raw.match(/^rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+%?)\s*\)$/);
    if (rgbaComma) {
        const val = rgbaComma[1];
        return val.endsWith('%') ? parseFloat(val) / 100 : parseFloat(val);
    }
    const rgbSlash = raw.match(/^rgba?\([^/]+\/\s*([\d.]+%?)\s*\)$/);
    if (rgbSlash) {
        const val = rgbSlash[1];
        return val.endsWith('%') ? parseFloat(val) / 100 : parseFloat(val);
    }
    if (raw.startsWith('rgb(')) return 1;
    return 0;
}

function isFullFrameRect(visWidth, visHeight, vw, vh) {
    if (vw <= 0 || vh <= 0 || visWidth <= 0 || visHeight <= 0) {
        return { isBothFull: false, isSingleAxisFull: false };
    }
    const isBothFull = visWidth >= vw * 0.85 && visHeight >= vh * 0.85;
    const isSingleAxisFull =
        (visWidth >= vw * 0.85 || visHeight >= vh * 0.85) &&
        (visWidth * visHeight) >= (vw * vh * 0.20);
    return { isBothFull, isSingleAxisFull };
}

function getFullViewportOverlayInfo(el, vw, vh) {
    const result = { insideOverlay: false, insideModalDialog: false };
    if (!el || vw <= 0 || vh <= 0) return result;
    let curr = el;
    while (curr && curr !== document.body && curr !== document.documentElement) {
        if (curr.nodeType === 1 && typeof curr.getBoundingClientRect === 'function') {
            const cRect = curr.getBoundingClientRect();
            if (cRect.width >= vw * 0.80 && cRect.height >= vh * 0.80) {
                const role = (typeof curr.getAttribute === 'function' && curr.getAttribute('role')) || '';
                const ariaModal = (typeof curr.getAttribute === 'function' && curr.getAttribute('aria-modal')) || '';
                const isDialog = (curr.tagName === 'DIALOG' && curr.hasAttribute('open')) ||
                    role.toLowerCase() === 'dialog' ||
                    ariaModal.toLowerCase() === 'true';
                let isFixed = Boolean(curr.style && curr.style.position === 'fixed');
                if (!isFixed && typeof window.getComputedStyle === 'function') {
                    try {
                        isFixed = window.getComputedStyle(curr).position === 'fixed';
                    } catch (e) {}
                }
                if (isFixed || isDialog) {
                    result.insideOverlay = true;
                    if (isDialog) {
                        result.insideModalDialog = true;
                        return result;
                    }
                }
            }
        }
        curr = curr.parentElement || (curr.parentNode && curr.parentNode.host);
    }
    return result;
}

function isInsideFullViewportOverlay(el, vw, vh) {
    return getFullViewportOverlayInfo(el, vw, vh).insideOverlay;
}

function isVisibleForegroundElement(el) {
    if (!el || !el.isConnected || typeof el.getBoundingClientRect !== 'function') return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 25 || rect.height < 25) return false;
    if (typeof window.getComputedStyle === 'function') {
        try {
            const st = window.getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
            const op = parseFloat(st.opacity);
            if (Number.isFinite(op) && op <= 0.05) return false;
        } catch (e) {}
    }
    return true;
}

function isElementOccludingVideo(topEl, video, vw, vh) {
    if (!topEl || topEl === video || topEl === document.body || topEl === document.documentElement) {
        return false;
    }
    if (topEl.nodeType !== 1) return false;
    if (topEl.classList && topEl.classList.contains('vsc-controller-host')) return false;
    if (typeof topEl.closest === 'function' && topEl.closest('.vsc-controller-host')) return false;
    if (typeof topEl.contains === 'function' && topEl.contains(video)) return false;
    if (typeof video.contains === 'function' && video.contains(topEl)) return false;

    const tag = (topEl.nodeName || '').toUpperCase();
    if (tag === 'VIDEO' || tag === 'IFRAME') {
        return isVisibleForegroundElement(topEl);
    }

    if (vw <= 0 || vh <= 0 || typeof topEl.getBoundingClientRect !== 'function') {
        return false;
    }
    const topRect = topEl.getBoundingClientRect();
    if (topRect.width < vw * 0.5 || topRect.height < vh * 0.5) {
        return false;
    }

    if (typeof topEl.closest === 'function') {
        const dialogAncestor = topEl.closest('[role="dialog"], [aria-modal="true"], dialog[open]');
        if (dialogAncestor && (!dialogAncestor.contains || !dialogAncestor.contains(video))) {
            return true;
        }
    }

    if (typeof topEl.querySelectorAll === 'function') {
        const nestedMedia = topEl.querySelectorAll('video, iframe');
        for (let i = 0; i < nestedMedia.length; i++) {
            const mediaEl = nestedMedia[i];
            if (mediaEl !== video && isVisibleForegroundElement(mediaEl)) {
                return true;
            }
        }
    }

    if (typeof window.getComputedStyle === 'function') {
        try {
            const style = window.getComputedStyle(topEl);
            if (style.display !== 'none' && style.visibility !== 'hidden') {
                const alpha = parseCssBackgroundAlpha(style.backgroundColor);
                if (alpha >= 0.35) return true;
                if (style.backgroundImage && style.backgroundImage !== 'none') return true;
            }
        } catch (e) {}
    } else if (topEl.style) {
        if (parseCssBackgroundAlpha(topEl.style.backgroundColor) >= 0.35) return true;
        if (topEl.style.backgroundImage && topEl.style.backgroundImage !== 'none') return true;
    }

    return false;
}

function isVideoOccluded(video, rect, visInfo, vw, vh) {
    if (typeof document.elementsFromPoint !== 'function') return false;
    if (!video || !visInfo || !visInfo.isVisible) return false;
    const effVw = vw || window.innerWidth || document.documentElement.clientWidth || 0;
    const effVh = vh || window.innerHeight || document.documentElement.clientHeight || 0;
    if (effVw <= 0 || effVh <= 0) return false;

    const rawCx = (visInfo.visibleLeft + visInfo.visibleRight) / 2;
    const rawCy = (visInfo.visibleTop + visInfo.visibleBottom) / 2;
    const cx = Math.max(0, Math.min(effVw - 1, rawCx));
    const cy = Math.max(0, Math.min(effVh - 1, rawCy));

    let stack;
    try {
        stack = document.elementsFromPoint(cx, cy);
    } catch (e) {
        return false;
    }
    if (!Array.isArray(stack) || stack.length === 0) return false;

    for (let i = 0; i < stack.length; i++) {
        const topEl = stack[i];
        if (topEl === video) {
            return false;
        }
        if (isElementOccludingVideo(topEl, video, effVw, effVh)) {
            return true;
        }
    }
    return false;
}

function scoreFullFrameCandidate(el, visInfo, vw, vh) {
    const visW = visInfo.visibleRight - visInfo.visibleLeft;
    const visH = visInfo.visibleBottom - visInfo.visibleTop;
    const area = Math.max(0, visW) * Math.max(0, visH);
    const { isBothFull, isSingleAxisFull } = isFullFrameRect(visW, visH, vw, vh);
    let score = area;
    if (isBothFull) score += 1e12;
    else if (isSingleAxisFull) score += 5e11;
    if ((el.nodeName || '').toUpperCase() === 'VIDEO') {
        if (!el.paused) score += 1e10;
        if (el.readyState >= 1 || el.videoWidth > 0) score += 1e9;
    }
    return { score, area, isBothFull, isSingleAxisFull };
}

function getExclusiveFullFrameState(vw, vh, useCache = false) {
    const effVw = vw || window.innerWidth || document.documentElement.clientWidth || 0;
    const effVh = vh || window.innerHeight || document.documentElement.clientHeight || 0;
    const fsElement = document.fullscreenElement || document.webkitFullscreenElement || null;
    const now = Date.now();

    if (
        useCache &&
        cachedFullFrameState &&
        (now - cachedFullFrameState.timestamp) < 16 &&
        cachedFullFrameState.fsElement === fsElement &&
        cachedFullFrameState.vw === effVw &&
        cachedFullFrameState.vh === effVh
    ) {
        return cachedFullFrameState.state;
    }

    let state = {
        active: false,
        mode: 'none',
        video: null,
        iframe: null,
        fsElement: null
    };

    if (fsElement) {
        const fsTag = (fsElement.nodeName || '').toUpperCase();
        if (fsTag === 'VIDEO') {
            state = { active: true, mode: 'native', video: fsElement, iframe: null, fsElement };
        } else if (fsTag === 'IFRAME') {
            state = { active: true, mode: 'native', video: null, iframe: fsElement, fsElement };
        } else {
            let unoccludedBest = null;
            let fallbackBest = null;

            for (const v of attachedVideos) {
                if (!v || !v.isConnected || v.nodeName !== 'VIDEO') continue;
                if (!isNodeInsideComposed(fsElement, v)) continue;
                const vRect = v.getBoundingClientRect();
                const vis = getElementVisibilityInfo(v, true, vRect);
                if (!vis.isVisible) continue;

                const metrics = scoreFullFrameCandidate(v, vis, effVw, effVh);
                const occluded = isVideoOccluded(v, vRect, vis, effVw, effVh);
                const cand = { el: v, ...metrics };
                if (!occluded) {
                    if (!unoccludedBest || cand.score > unoccludedBest.score) {
                        unoccludedBest = cand;
                    }
                } else if (!fallbackBest || cand.score > fallbackBest.score) {
                    fallbackBest = cand;
                }
            }

            let bestIframe = null;
            if (typeof fsElement.getElementsByTagName === 'function') {
                const iframes = fsElement.getElementsByTagName('iframe');
                for (let i = 0; i < iframes.length; i++) {
                    const frame = iframes[i];
                    if (!frame || !frame.isConnected) continue;
                    const fRect = frame.getBoundingClientRect();
                    const vis = getElementVisibilityInfo(frame, true, fRect);
                    if (!vis.isVisible) continue;
                    const metrics = scoreFullFrameCandidate(frame, vis, effVw, effVh);
                    if ((metrics.isBothFull || metrics.isSingleAxisFull) && !isVideoOccluded(frame, fRect, vis, effVw, effVh)) {
                        if (!bestIframe || metrics.area > bestIframe.area) {
                            bestIframe = { el: frame, ...metrics };
                        }
                    }
                }
            }

            const bestVideo = unoccludedBest || fallbackBest;
            if (bestIframe && (!bestVideo || bestIframe.area > bestVideo.area)) {
                state = { active: true, mode: 'native', video: null, iframe: bestIframe.el, fsElement };
            } else {
                state = { active: true, mode: 'native', video: bestVideo ? bestVideo.el : null, iframe: null, fsElement };
            }
        }
    } else if (effVw > 0 && effVh > 0) {
        let bestCssVideo = null;
        for (const v of attachedVideos) {
            if (!v || !v.isConnected || v.nodeName !== 'VIDEO') continue;
            const vRect = v.getBoundingClientRect();
            const vis = getElementVisibilityInfo(v, true, vRect);
            if (!vis.isVisible) continue;
            const metrics = scoreFullFrameCandidate(v, vis, effVw, effVh);
            const visW = vis.visibleRight - vis.visibleLeft;
            const visH = vis.visibleBottom - vis.visibleTop;
            const overlayInfo = !metrics.isBothFull ? getFullViewportOverlayInfo(v, effVw, effVh) : null;
            const qualifies = metrics.isBothFull ||
                (overlayInfo && overlayInfo.insideOverlay && metrics.isSingleAxisFull) ||
                (overlayInfo && overlayInfo.insideModalDialog && (visW >= effVw * 0.55 || visH >= effVh * 0.65) && metrics.area >= (effVw * effVh * 0.20));
            if (!qualifies) continue;
            if (isVideoOccluded(v, vRect, vis, effVw, effVh)) continue;
            if (!bestCssVideo || metrics.score > bestCssVideo.score) {
                bestCssVideo = { el: v, ...metrics };
            }
        }

        if (bestCssVideo) {
            state = { active: true, mode: 'css', video: bestCssVideo.el, iframe: null, fsElement: null };
        } else {
            const iframes = document.getElementsByTagName('iframe');
            if (iframes && iframes.length > 0) {
                let bestCssIframe = null;
                for (let i = 0; i < iframes.length; i++) {
                    const frame = iframes[i];
                    if (!frame || !frame.isConnected) continue;
                    const fRect = frame.getBoundingClientRect();
                    const vis = getElementVisibilityInfo(frame, true, fRect);
                    if (!vis.isVisible) continue;
                    const metrics = scoreFullFrameCandidate(frame, vis, effVw, effVh);
                    if ((metrics.isBothFull || metrics.isSingleAxisFull) && isInsideFullViewportOverlay(frame, effVw, effVh)) {
                        if (!isVideoOccluded(frame, fRect, vis, effVw, effVh)) {
                            if (!bestCssIframe || metrics.area > bestCssIframe.area) {
                                bestCssIframe = { el: frame, ...metrics };
                            }
                        }
                    }
                }
                if (bestCssIframe) {
                    state = { active: true, mode: 'css', video: null, iframe: bestCssIframe.el, fsElement: null };
                }
            }
        }
    }

    if (useCache) {
        cachedFullFrameState = { timestamp: now, fsElement, vw: effVw, vh: effVh, state };
    }
    return state;
}

function syncChildIframeSuppression(exclusiveState) {
    const iframes = document.getElementsByTagName('iframe');
    if (!iframes || iframes.length === 0) return;

    for (let i = 0; i < iframes.length; i++) {
        const frame = iframes[i];
        if (!frame || !frame.contentWindow) continue;
        const isAllowedFsFrame = Boolean(
            exclusiveState &&
            exclusiveState.active &&
            (
                frame === exclusiveState.iframe ||
                isNodeInsideComposed(exclusiveState.fsElement, frame)
            )
        );
        const shouldSuppress = Boolean(
            isSuppressedByParentFrame ||
            (exclusiveState && exclusiveState.active && !isAllowedFsFrame)
        );
        const prev = suppressedIframeState.get(frame) || false;
        if (prev !== shouldSuppress) {
            suppressedIframeState.set(frame, shouldSuppress);
            try {
                frame.contentWindow.postMessage({
                    source: '414-vsc-fullscreen-sync',
                    suppressed: shouldSuppress
                }, '*');
            } catch (e) {}
        }
    }
}

function attachController(video, initialSpeed) {
    if (video.dataset.vscAttached) return;

    // Ignore YouTube TV preview videos to prevent ghost overlays in fullscreen
    if (window.location.hostname === 'tv.youtube.com' && video.id === 'id-tenx-video') {
        return;
    }
    video.dataset.vscAttached = 'true';
    attachedVideos.add(video);
    const resizeObserver = ensureVideoResizeObserver();
    if (resizeObserver && typeof resizeObserver.observe === 'function') {
        try {
            resizeObserver.observe(video);
        } catch (e) {}
    }

    // Apply initial speed if provided and valid
    if (initialSpeed && initialSpeed !== 1.0) {
        video.playbackRate = initialSpeed;
    }

    // Set initial target for enforcement
    videoTargetSpeeds.set(video, video.playbackRate);
    videoOverrideState.set(video, { active: false, originalSpeed: null });
    resetVideoLiveState(video);
    if (video.readyState >= 1) {
        evaluateLiveStreamAutoReset(video, true);
    }

    // Create Host
    const host = document.createElement('div');
    host._vscVideo = video;
    activeHosts.add(host);
    host.className = 'vsc-controller-host';
    host.style.position = 'fixed';
    host.style.zIndex = '2147483647';
    host.style.pointerEvents = 'none';
    host.style.top = '-9999px';
    host.style.left = '-9999px';
    host.style.right = 'auto';
    host.style.bottom = 'auto';
    host.style.margin = '0';
    host.style.padding = '0';
    host.style.transform = 'none';

    // Shadow DOM
    const shadow = host.attachShadow({ mode: 'open' });

    // Styles
    const style = document.createElement('style');
    style.textContent = `
      .vsc-controller {
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;       
        background: rgba(0, 0, 0, ${currentConfig.options.opacity});
        border-radius: 4px;
        color: #fff;
        padding: 5px 10px;
        font-size: 16px;
        cursor: pointer;
        transition: opacity 0.2s, background 0.2s;
        pointer-events: auto;
        display: inline-flex;
        align-items: center;
        gap: 8px;
        opacity: ${currentConfig.options.hideDefault ? '0' : currentConfig.options.opacity};
        user-select: none;
      }
      .vsc-controller:hover {
        opacity: 1;
        background: rgba(0, 0, 0, 0.8);
      }

      .vsc-btn {
        width: ${currentConfig.options.buttonSize}px;
        height: ${currentConfig.options.buttonSize}px;
        font-size: ${Math.max(10, currentConfig.options.buttonSize - 4)}px;
        background: rgba(255,255,255,0.2);
        border: none;
        color: white;
        border-radius: 50%;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        line-height: 1;
      }
      .vsc-btn:hover {
        background: rgba(255,255,255,0.4);
      }
      .vsc-btn:active {
        transform: scale(0.95);
      }

      .vsc-value {
        font-weight: bold;
        min-width: 30px;
        text-align: center;
      }

      .vsc-controls {
        display: none;
        gap: 4px;
      }

      .vsc-controller:hover .vsc-controls {
        display: flex;
      }

      :host(.vsc-hidden) .vsc-controller,
      :host(.vsc-fs-hidden) .vsc-controller {
          display: none;
      }
    `;
    shadow.appendChild(style);

    // Container
    const container = document.createElement('div');
    container.className = 'vsc-controller';

    // Indicator
    const valueDisplay = document.createElement('span');
    valueDisplay.className = 'vsc-value';
    valueDisplay.textContent = video.playbackRate.toFixed(1);
    videoValueDisplays.set(video, valueDisplay);

    // Controls
    const controls = document.createElement('div');
    controls.className = 'vsc-controls';

    const btnDecrease = createBtn('-', () => updateSpeed(video, -0.1));
    const btnIncrease = createBtn('+', () => updateSpeed(video, 0.1));
    const btnRewind = createBtn('<<', () => { video.currentTime -= 10; });
    const btnAdvance = createBtn('>>', () => { video.currentTime += 10; });
    const btnReset = createBtn('R', () => updateSpeed(video, 0, true));

    controls.append(btnDecrease, btnIncrease, btnRewind, btnAdvance, btnReset);
    container.append(valueDisplay, controls);
    shadow.appendChild(container);

    // Attach Drag & Reset
    container.addEventListener('mousedown', onMouseDown);
    container.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        e.preventDefault();
        dragOffset = { x: 0, y: 0 };
    });
    container.addEventListener('contextmenu', (e) => e.stopPropagation(), true); // Allow native menu
    container.style.cursor = 'move';

    // -------------------------------------------------------------------------
    // EVENT LISTENERS (Video)
    // -------------------------------------------------------------------------

    // Listen for 'play' to late-bind anchor (e.g. pre-loaded audio starts playing on click)
    video.addEventListener('play', () => {
        if (!videoAnchors.has(video)) {
            tryAnchor(video);
        }
    });

    // Rate Change Handler (Display Update + Force Enforcement)
    let enforcementTimeout;
    function handleRateChange() {
        // Update UI immediately for responsiveness
        syncVideoSpeedDisplay(video);

        // Check override state [FIX 2: Enforcement Conflict]
        const overrideState = videoOverrideState.get(video);
        const isOverriding = overrideState && overrideState.active;

        // Force Enforcement Logic
        if (currentConfig.options.forceLastSaved && !isOverriding) {
            const target = videoTargetSpeeds.get(video);

            // If strictly different
            if (target && Math.abs(video.playbackRate - target) > 0.05) {
                // Do NOT correct immediately (causes synchronous thrashing/warnings)
                // Wait for the player's potential spam of events to settle.
                clearTimeout(enforcementTimeout);
                enforcementTimeout = setTimeout(() => {
                     // Re-check after letting the dust settle
                     const currentOverride = videoOverrideState.get(video);
                     if (currentOverride && currentOverride.active) return;

                     if (Math.abs(video.playbackRate - target) > 0.05) {
                         debugLog("Enforcing speed", target, "over", video.playbackRate);
                         video.playbackRate = target;
                         syncVideoSpeedDisplay(video);
                     }
                }, 500); // 500ms grace period
            }
        }

        // If override is active, ensure we stay at override speed
        if (isOverriding) {
            const desired = typeof overrideState.overrideSpeed === 'number'
                ? overrideState.overrideSpeed
                : (currentConfig.options.keySpeed || 2.0);
            if (Math.abs(video.playbackRate - desired) > 0.05) {
                 // The site tried to fight back? Force it.
                 // Use a small timeout to avoid max stack if they really fight
                 setTimeout(() => {
                     video.playbackRate = desired;
                     syncVideoSpeedDisplay(video);
                 }, 0);
            }
        }
    }

    video.addEventListener('ratechange', handleRateChange);

    // Reset live-stream tracking when SPA players reuse the same <video> element for a new video
    video.addEventListener('emptied', () => {
        resetVideoLiveState(video);
    });

    video.addEventListener('loadedmetadata', () => {
        evaluateLiveStreamAutoReset(video, true);
    });

    video.addEventListener('durationchange', () => {
        const state = getOrCreateVideoLiveState(video);
        evaluateLiveStreamAutoReset(video, !state.hasResetForCurrentLive);
    });

    video.addEventListener('timeupdate', () => {
        const state = getOrCreateVideoLiveState(video);
        const now = Date.now();
        if (now - state.lastCheckMs < LIVE_CHECK_INTERVAL_MS) return;
        state.lastCheckMs = now;
        evaluateLiveStreamAutoReset(video, false);
    });

    // Prevent site scripts from pausing the video mid-hold while Spacebar speed override is active
    let lastOverrideResumeMs = 0;
    video.addEventListener('pause', () => {
        const overrideState = videoOverrideState.get(video);
        if (overrideState && overrideState.active && overrideTriggeredByKey && !video.ended && video.isConnected) {
            const now = Date.now();
            if (now - lastOverrideResumeMs > 30) {
                lastOverrideResumeMs = now;
                video.play().catch(() => {});
            }
        }
    });

    // Append Host
    const initialHostParent = document.body || document.documentElement;
    if (initialHostParent) {
        initialHostParent.appendChild(host);
    }

    let wasFS = false;
    let lastAnotherVideoFS = false;
    let lastRectTop = NaN;
    let lastRectLeft = NaN;
    let lastRectWidth = NaN;
    let lastRectHeight = NaN;
    let lastDragX = NaN;
    let lastDragY = NaN;
    let lastVisibilityCheckMs = 0;
    let lastCheckEpoch = -1;
    let lastShouldShow = false;
    let lastCssVisible = false;
    let lastClipTop = 0;
    let lastClipBottom = Infinity;
    let lastClipLeft = 0;
    let lastClipRight = Infinity;
    let lastHostDisplay = '';
    let lastHostTop = '';
    let lastHostLeft = '';
    let hostWriteSeq = 0;
    let hasPendingHostWrite = false;
    let idleSyncTimer = null;
    let rafPending = false;

    function wakeSync() {
        if (rafPending) return;
        if (idleSyncTimer) {
            clearTimeout(idleSyncTimer);
            idleSyncTimer = null;
        }
        rafPending = true;
        requestAnimationFrame(syncPosition);
    }
    activeSyncWakeCallbacks.add(wakeSync);

    function scheduleNextSync() {
        if (isGloballyDisabled || !video.isConnected) {
            activeSyncWakeCallbacks.delete(wakeSync);
            return;
        }
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            idleSyncTimer = setTimeout(() => {
                idleSyncTimer = null;
                syncPosition();
            }, 1000);
            if (typeof idleSyncTimer?.unref === 'function') idleSyncTimer.unref();
            return;
        }
        if (isDragging || (Date.now() - lastViewportActivityMs) < 250) {
            rafPending = true;
            requestAnimationFrame(syncPosition);
        } else {
            idleSyncTimer = setTimeout(() => {
                idleSyncTimer = null;
                syncPosition();
            }, 250);
            if (typeof idleSyncTimer?.unref === 'function') idleSyncTimer.unref();
        }
    }

    // Position Sync Loop (Read-first, batched microtask DOM writes to prevent multi-video rAF layout thrashing)
    function syncPosition() {
        rafPending = false;
        // If disabled or disconnected, remove and stop
        if (isGloballyDisabled || !video.isConnected) {
            if (idleSyncTimer) {
                clearTimeout(idleSyncTimer);
                idleSyncTimer = null;
            }
            if (videoResizeObserver && typeof videoResizeObserver.unobserve === 'function') {
                try {
                    videoResizeObserver.unobserve(video);
                } catch (e) {}
            }
            activeSyncWakeCallbacks.delete(wakeSync);
            host.remove();
            activeHosts.delete(host);
            attachedVideos.delete(video);
            if (activeClickedVideo === video) activeClickedVideo = null;
            if (spaceTargetVideo === video) spaceTargetVideo = null;
            delete video.dataset.vscAttached;
            videoTargetSpeeds.delete(video);
            videoValueDisplays.delete(video);
            videoAnchors.delete(video);
            return;
        }

        syncVideoSpeedDisplay(video);

        const rect = video.getBoundingClientRect();
        const vw = window.innerWidth || document.documentElement.clientWidth || 0;
        const vh = window.innerHeight || document.documentElement.clientHeight || 0;
        const exclusiveState = getExclusiveFullFrameState(vw, vh, true);
        syncChildIframeSuppression(exclusiveState);

        const fsElement = exclusiveState.fsElement;
        const isExclusiveWinner = Boolean(exclusiveState.active && video === exclusiveState.video);
        const isSuppressedByExclusive = Boolean(isSuppressedByParentFrame || (exclusiveState.active && !isExclusiveWinner));
        const isRelatedToFS = Boolean(fsElement && isExclusiveWinner && isNodeInsideComposed(fsElement, video));
        const isFS = isExclusiveWinner;

        // Reset drag offset and visibility cache when entering or exiting exclusive full-frame view
        if (isFS !== wasFS) {
            wasFS = isFS;
            dragOffset = { x: 0, y: 0 };
            lastVisibilityCheckMs = 0;
            lastCheckEpoch = -1;
        }

        // 1. Fullscreen / Exclusive Full-Frame Handling
        const targetParent = isRelatedToFS ? fsElement : (document.body || document.documentElement);
        if (targetParent && host.parentNode !== targetParent) {
            targetParent.appendChild(host);
            lastHostDisplay = '';
            lastHostTop = '';
            lastHostLeft = '';
        }

        if (isSuppressedByExclusive !== lastAnotherVideoFS) {
            lastAnotherVideoFS = isSuppressedByExclusive;
            host.classList.toggle('vsc-fs-hidden', isSuppressedByExclusive);
            if (!isSuppressedByExclusive) {
                lastVisibilityCheckMs = 0;
            }
        }

        if (isSuppressedByExclusive) {
            hostWriteSeq++;
            hasPendingHostWrite = false;
            if (lastHostDisplay !== 'none' || host.style.display !== 'none') {
                host.style.display = 'none';
                lastHostDisplay = 'none';
            }
            scheduleNextSync();
            return;
        }

        // 2. Regular Positioning and Visibility
        const isAudio = video.nodeName === 'AUDIO';

        let shouldShow = false;
        let posTop = 0;
        let posLeft = 0;

        if (isAudio) {
            const anchor = videoAnchors.get(video);
            const anchorInfo = anchor ? getElementVisibilityInfo(anchor, true) : null;
            const anchorVisible = anchorInfo ? anchorInfo.isVisible : false;
            shouldShow = !video.paused || (video.paused && anchorVisible);

            const anchorRect = (anchor && anchor.isConnected) ? anchor.getBoundingClientRect() : null;
            const refTop = (anchorInfo && anchorInfo.isVisible) ? anchorInfo.visibleBottom : (anchorRect ? anchorRect.bottom : 0);
            const refLeft = (anchorInfo && anchorInfo.isVisible) ? anchorInfo.visibleLeft : (anchorRect ? anchorRect.left : 10);
            posTop = refTop + 10 + dragOffset.y;
            posLeft = refLeft + dragOffset.x;
        } else if (isExclusiveWinner) {
            // Winning Native Fullscreen or CSS Full-Frame video: enforce true visibility and clamp to visible bounds
            const visInfo = getElementVisibilityInfo(video, true, rect);
            shouldShow = visInfo.isVisible;
            posTop = visInfo.visibleTop + 10 + dragOffset.y;
            posLeft = visInfo.visibleLeft + 10 + dragOffset.x;
        } else {
            // Fast off-screen rejection before any DOM/style checks
            if (rect.width <= 0 || rect.height <= 0 || rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw) {
                shouldShow = false;
                lastShouldShow = false;
            } else {
                const now = Date.now();
                const epochMatch = (lastCheckEpoch === overlayEpoch);
                const sizeUnchanged = (
                    rect.width === lastRectWidth &&
                    rect.height === lastRectHeight
                );
                const positionUnchanged = (
                    sizeUnchanged &&
                    rect.top === lastRectTop &&
                    rect.left === lastRectLeft &&
                    dragOffset.x === lastDragX &&
                    dragOffset.y === lastDragY
                );

                posTop = rect.top + 10 + dragOffset.y;
                posLeft = rect.left + 10 + dragOffset.x;

                if (!isDragging && epochMatch && positionUnchanged && (now - lastVisibilityCheckMs) < 250) {
                    shouldShow = lastShouldShow;
                } else if (!isDragging && epochMatch && sizeUnchanged && (now - lastVisibilityCheckMs) < 250) {
                    // During scroll, rect.top/left shift while rect.width/height remain constant.
                    // Avoid expensive checkVisibility() & ancestor DOM reads on intermediate scroll frames.
                    lastRectTop = rect.top;
                    lastRectLeft = rect.left;
                    lastDragX = dragOffset.x;
                    lastDragY = dragOffset.y;
                    const visTop = Math.max(rect.top, 0, lastClipTop);
                    const visBottom = Math.min(rect.bottom, vh, lastClipBottom);
                    const visLeft = Math.max(rect.left, 0, lastClipLeft);
                    const visRight = Math.min(rect.right, vw, lastClipRight);
                    const isBoxVisible = lastCssVisible && (visBottom - visTop >= 25) && (visRight - visLeft >= 25);
                    shouldShow = (
                        isBoxVisible &&
                        posTop >= visTop - 5 &&
                        posTop <= visBottom - 15 &&
                        posLeft >= visLeft - 5 &&
                        posLeft <= visRight - 15
                    );
                    lastShouldShow = shouldShow;
                } else {
                    lastRectTop = rect.top;
                    lastRectLeft = rect.left;
                    lastRectWidth = rect.width;
                    lastRectHeight = rect.height;
                    lastDragX = dragOffset.x;
                    lastDragY = dragOffset.y;
                    lastVisibilityCheckMs = now;
                    lastCheckEpoch = overlayEpoch;

                    // Normal Feed / Inline Video: Lock 1:1 relative to video coordinates
                    const visInfo = getElementVisibilityInfo(video, true, rect);
                    const occluded = visInfo.isVisible ? isVideoOccluded(video, rect, visInfo, vw, vh) : false;
                    const effectivelyVisible = visInfo.isVisible && !occluded;
                    lastCssVisible = effectivelyVisible;
                    if (effectivelyVisible) {
                        lastClipTop = visInfo.visibleTop > rect.top ? visInfo.visibleTop : 0;
                        lastClipBottom = visInfo.visibleBottom < rect.bottom ? visInfo.visibleBottom : vh;
                        lastClipLeft = visInfo.visibleLeft > rect.left ? visInfo.visibleLeft : 0;
                        lastClipRight = visInfo.visibleRight < rect.right ? visInfo.visibleRight : vw;
                    } else {
                        lastClipTop = 0;
                        lastClipBottom = vh;
                        lastClipLeft = 0;
                        lastClipRight = vw;
                    }

                    // Hide overlay when its position on the video is scrolled out of view, occluded, or under sticky headers
                    const isPosVisible = (
                        effectivelyVisible &&
                        posTop >= visInfo.visibleTop - 5 &&
                        posTop <= visInfo.visibleBottom - 15 &&
                        posLeft >= visInfo.visibleLeft - 5 &&
                        posLeft <= visInfo.visibleRight - 15
                    );
                    shouldShow = isPosVisible;
                    lastShouldShow = shouldShow;
                }
            }
        }

        const cbOffset = shouldShow ? getFixedContainingBlockOffset(host.parentNode, fsElement) : { top: 0, left: 0 };
        const adjustedTop = posTop - cbOffset.top;
        const adjustedLeft = posLeft - cbOffset.left;

        const targetDisplay = shouldShow ? 'block' : 'none';
        const targetTop = shouldShow ? `${Math.round(adjustedTop)}px` : lastHostTop;
        const targetLeft = shouldShow ? `${Math.round(adjustedLeft)}px` : lastHostLeft;
        const needsDisplayWrite = lastHostDisplay !== targetDisplay;
        const needsTopWrite = shouldShow && lastHostTop !== targetTop;
        const needsLeftWrite = shouldShow && lastHostLeft !== targetLeft;

        if (needsDisplayWrite || needsTopWrite || needsLeftWrite) {
            const writePos = shouldShow;
            hasPendingHostWrite = true;
            const writeSeq = ++hostWriteSeq;
            Promise.resolve().then(() => {
                if (!host.isConnected || writeSeq !== hostWriteSeq) return;
                hasPendingHostWrite = false;
                if (lastHostDisplay !== targetDisplay) {
                    host.style.display = targetDisplay;
                    lastHostDisplay = targetDisplay;
                }
                if (writePos) {
                    if (lastHostTop !== targetTop) {
                        host.style.top = targetTop;
                        lastHostTop = targetTop;
                    }
                    if (lastHostLeft !== targetLeft) {
                        host.style.left = targetLeft;
                        lastHostLeft = targetLeft;
                    }
                }
            });
        } else if (hasPendingHostWrite) {
            // Cancel an earlier uncommitted microtask so stale coordinates cannot overwrite the current state.
            hostWriteSeq++;
            hasPendingHostWrite = false;
        }

        scheduleNextSync();
    }

    rafPending = true;
    requestAnimationFrame(syncPosition);
}

function triggerOverride(video, active) {
    const state = videoOverrideState.get(video) || { active: false, originalSpeed: null, overrideSpeed: null };
    const overrideSpeed = currentConfig.options.keySpeed || 2.0;

    if (active) {
        if (state.active) return; // Already active

        const currentRate = Number(video.playbackRate);
        const effectiveRate = Number.isFinite(currentRate) ? currentRate : DEFAULT_SPEED;
        let targetOverrideSpeed = overrideSpeed;

        if (effectiveRate > DEFAULT_SPEED + 0.05) {
            if (currentConfig.options.holdSlowDownIfSpedUp) {
                targetOverrideSpeed = DEFAULT_SPEED;
            } else {
                // Keep at the current sped up speed
                return;
            }
        }

        // Never speed up while already at the live edge (causes buffering/stalling)
        if (targetOverrideSpeed > DEFAULT_SPEED + 0.05) {
            const liveState = getLiveStreamState(video);
            if (liveState.isLive && liveState.isAtLiveEdge) {
                return;
            }
        }

        state.active = true;
        state.originalSpeed = effectiveRate;
        state.overrideSpeed = targetOverrideSpeed;
        videoOverrideState.set(video, state);

        // Apply speed
        video.playbackRate = targetOverrideSpeed;
        syncVideoSpeedDisplay(video);

    } else {
        if (!state.active) return; // Not active

        state.active = false;
        const restoreSpeed = state.originalSpeed || DEFAULT_SPEED;
        state.originalSpeed = null;
        state.overrideSpeed = null;
        videoOverrideState.set(video, state);

        // Restore speed
        video.playbackRate = restoreSpeed;
        syncVideoSpeedDisplay(video);

        // Sync target speed so enforcement doesn't fight the restore
        videoTargetSpeeds.set(video, restoreSpeed);
    }
}

// -----------------------------------------------------------------------------
// GLOBAL OVERRIDE HANDLERS (Capture Phase)
// -----------------------------------------------------------------------------
// We use capture to catch events before sites (like Crunchyroll) swallow them.
// We use geometric checks because many sites put transparent divs over the video.

let overrideTriggeredByMouse = false;
let overrideTriggeredByKey = false;
let shouldSuppressClick = false;
let spaceKeyPending = false;
let spaceTimer = null;
let activeClickedVideo = null;
let spaceTargetVideo = null;
let spaceBridgedWindows = null;
let userClickedOutsideVideo = false;
let lastFocusWasKeyboard = false;

const NON_TEXT_INPUT_TYPES = new Set([
    'range', 'button', 'submit', 'reset', 'checkbox', 'radio', 'color', 'file', 'image', 'hidden'
]);

function isTextInputElement(el) {
    if (!el || !el.tagName || el.tagName.toUpperCase() !== 'INPUT') return false;
    const rawType = (typeof el.getAttribute === 'function' && el.getAttribute('type')) || el.type || 'text';
    return !NON_TEXT_INPUT_TYPES.has(String(rawType).toLowerCase());
}

function isElementEditable(el) {
    if (!el || typeof el !== 'object') return false;
    if (el.nodeType && el.nodeType !== 1) return false;

    const tagName = el.tagName ? el.tagName.toUpperCase() : '';
    if (tagName === 'INPUT') {
        return isTextInputElement(el);
    }
    if (tagName === 'TEXTAREA' || tagName === 'SELECT') {
        return true;
    }

    if (el.isContentEditable === true) {
        return true;
    }

    if (typeof el.getAttribute === 'function') {
        const ce = el.getAttribute('contenteditable');
        if (ce === '' || ce === 'true' || ce === 'plaintext-only') {
            return true;
        }
        const role = (el.getAttribute('role') || '').toLowerCase();
        if (role === 'textbox' || role === 'searchbox' || role === 'combobox') {
            return true;
        }
    }

    if (typeof el.closest === 'function') {
        const editableAncestor = el.closest(
            'textarea, select, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [role="textbox"], [role="searchbox"], [role="combobox"]'
        );
        if (editableAncestor) return true;
        const inputAncestor = el.closest('input');
        if (inputAncestor && isTextInputElement(inputAncestor)) return true;
    }

    return false;
}

function isTypingOrEditing(e) {
    if (e && (e.isComposing || e.ctrlKey || e.altKey || e.metaKey)) {
        return true;
    }

    if (e && isElementEditable(e.target)) {
        return true;
    }

    if (e && typeof e.composedPath === 'function') {
        const path = e.composedPath();
        for (const node of path) {
            if (isElementEditable(node)) return true;
        }
    }

    let active = document.activeElement;
    while (active) {
        if (isElementEditable(active)) return true;
        if (active.shadowRoot && active.shadowRoot.activeElement && active.shadowRoot.activeElement !== active) {
            active = active.shadowRoot.activeElement;
        } else {
            break;
        }
    }

    return false;
}

function isElementHiddenOrInert(el) {
    let curr = el;
    while (curr && curr !== document.body && curr !== document.documentElement) {
        if (curr.nodeType === 1) {
            if (
                curr.hasAttribute('hidden') ||
                curr.hasAttribute('inert') ||
                curr.getAttribute('aria-hidden') === 'true' ||
                curr.getAttribute('data-overlay-visible') === 'false' ||
                (curr.classList && curr.classList.contains('cr-speed-controls-hidden'))
            ) {
                return true;
            }
            if (typeof window.getComputedStyle === 'function') {
                const style = window.getComputedStyle(curr);
                if (
                    style.display === 'none' ||
                    style.visibility === 'hidden' ||
                    style.visibility === 'collapse' ||
                    style.opacity === '0' ||
                    style.pointerEvents === 'none'
                ) {
                    return true;
                }
            }
        }
        curr = curr.parentElement || (curr.parentNode && curr.parentNode.host);
    }
    return false;
}

function isInteractiveControlFocused(e, targetVideo = null) {
    const el = (e && e.target && e.target.nodeType === 1) ? e.target : document.activeElement;
    if (!el || typeof el.closest !== 'function') return false;
    const interactive = el.closest(
        'button, summary, ' +
        'input[type="button"], input[type="submit"], input[type="reset"], input[type="checkbox"], input[type="radio"], ' +
        '[role="button"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="switch"], [role="checkbox"], [role="radio"], [role="tab"]'
    );
    if (!interactive) return false;
    const rect = typeof interactive.getBoundingClientRect === 'function' ? interactive.getBoundingClientRect() : { width: 0, height: 0 };
    if (rect.width > 300 && rect.height > 300) return false; // Large video surface overlay

    // Auto-hidden player overlays (e.g. Crunchyroll opacity: 0; pointer-events: none;) retain focus on buttons
    // after clicks; never let invisible controls block Spacebar playback/speed control.
    if (isElementHiddenOrInert(interactive)) return false;

    // Play/pause buttons share the exact Tap=Toggle / Hold=Speedup semantics of VSC's Spacebar handler
    if (interactive.getAttribute && interactive.getAttribute('data-testid') === 'play-pause-button') {
        return false;
    }

    // Always yield to open popup menus / listboxes and explicit toggle inputs
    if (
        interactive.getAttribute('aria-expanded') === 'true' ||
        interactive.matches('input[type="checkbox"], input[type="radio"], [role="checkbox"], [role="radio"], [role="switch"]') ||
        interactive.closest('[role="menu"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="listbox"], [role="option"]')
    ) {
        return true;
    }

    // If focus landed on a button via mouse click (rather than Tab keyboard navigation),
    // keep Spacebar mapped to video playback & hold-to-speed-up instead of re-clicking buttons.
    if (!lastFocusWasKeyboard) {
        if (isCrunchyrollHost()) {
            return false;
        }
        if (interactive.closest(
            '[data-testid="bottom-controls-autohide"], [data-testid="top-controls-autohide"], ' +
            '[data-testid="middle-controls-autohide"], [data-testid="player-controls-root"], ' +
            '.vilos-controls-container, .ytp-chrome-bottom'
        )) {
            return false;
        }
        if (targetVideo && targetVideo.nodeName === 'VIDEO' && typeof targetVideo.getBoundingClientRect === 'function') {
            const vRect = targetVideo.getBoundingClientRect();
            if (vRect.width > 0 && vRect.height > 0 && rect.width > 0 && rect.height > 0) {
                const cx = rect.left + rect.width / 2;
                const cy = rect.top + rect.height / 2;
                if (cx >= vRect.left && cx <= vRect.right && cy >= vRect.top && cy <= vRect.bottom) {
                    return false;
                }
            }
        }
    }

    return true;
}

function isCrunchyrollHost() {
    const host = String((window.location && window.location.hostname) || '').toLowerCase();
    return host === 'crunchyroll.com' || host.endsWith('.crunchyroll.com');
}

function getSpaceTargetVideo() {
    const videos = Array.from(attachedVideos);
    const vw = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0;
    const vh = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;

    // 1. Priority: Fullscreen or CSS Full-Frame Video
    const fsElement = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsElement) {
        if (fsElement.nodeName === 'VIDEO' || (currentConfig.options.audio && fsElement.nodeName === 'AUDIO')) {
            return fsElement;
        }
        const exclusive = getExclusiveFullFrameState(vw, vh, false);
        if (exclusive.active && exclusive.video && isNodeInsideComposed(fsElement, exclusive.video)) {
            return exclusive.video;
        }
        const fsVideo = videos.find(v => isNodeInsideComposed(fsElement, v) && (v.nodeName !== 'VIDEO' || isVideoVisibleOnScreen(v))) ||
            videos.find(v => isNodeInsideComposed(fsElement, v));
        if (fsVideo) return fsVideo;
    }

    const cssExclusive = getExclusiveFullFrameState(vw, vh, false);
    if (cssExclusive.active && cssExclusive.video) {
        return cssExclusive.video;
    }

    // 2. Explicitly clicked video (must still be connected and visible)
    if (activeClickedVideo && activeClickedVideo.isConnected && attachedVideos.has(activeClickedVideo)) {
        if (activeClickedVideo.nodeName === 'AUDIO' || isVideoVisibleOnScreen(activeClickedVideo)) {
            return activeClickedVideo;
        }
    }

    // 3. On Crunchyroll, always target the visible player video even when unfocused / clicked outside
    if (isCrunchyrollHost()) {
        const playingVisible = videos.find(v => v && v.isConnected && v.nodeName === 'VIDEO' && !v.paused && isVideoVisibleOnScreen(v));
        if (playingVisible) return playingVisible;
        const anyVisible = videos.find(v => v && v.isConnected && v.nodeName === 'VIDEO' && isVideoVisibleOnScreen(v));
        if (anyVisible) return anyVisible;
    }

    // 4. Maximized player video (e.g. full-viewport player iframe) unless user explicitly clicked outside
    if (!userClickedOutsideVideo) {
        const vw = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0;
        const vh = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;

        if (vw > 0 && vh > 0) {
            const maximizedVideo = videos.find(v => {
                if (!v || !v.isConnected || v.nodeName !== 'VIDEO') return false;
                const rect = v.getBoundingClientRect();
                return rect.width >= vw * 0.85 && rect.height >= vh * 0.85;
            });
            if (maximizedVideo) return maximizedVideo;
        }
    }

    return null;
}

function getCrunchyrollBridgeWindows() {
    if (!isCrunchyrollHost()) {
        return null;
    }

    const vw = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0;
    const vh = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;

    // 1. Prefer any visible player iframe in the DOM (works even if outer page also has hidden preview <video>s
    // or if the user clicked outside the player so the video/iframe is not focused).
    const fsElement = document.fullscreenElement || document.webkitFullscreenElement;
    const iframes = document.querySelectorAll('iframe');
    const matched = [];
    for (let i = 0; i < iframes.length; i++) {
        const frame = iframes[i];
        if (!frame.contentWindow) continue;
        if (fsElement && isNodeInsideComposed(fsElement, frame)) {
            return [frame.contentWindow];
        }
        const rect = frame.getBoundingClientRect();
        const inViewport = (
            rect.width >= 200 &&
            rect.height >= 120 &&
            (vh <= 0 || (rect.bottom > 40 && rect.top < vh - 40)) &&
            (vw <= 0 || (rect.right > 40 && rect.left < vw - 40))
        );
        if (inViewport && !isElementHiddenOrInert(frame)) {
            matched.push(frame.contentWindow);
        }
    }
    if (matched.length > 0) {
        return matched;
    }

    // 2. Fallback for Shadow-DOM-wrapped player iframes on Crunchyroll watch pages
    const pathname = String((window.location && window.location.pathname) || '');
    if (pathname.includes('/watch') && window.frames && window.frames.length > 0) {
        if (window.scrollY < (vh || 800) * 0.85) {
            const wins = [];
            for (let i = 0; i < window.frames.length; i++) {
                if (window.frames[i]) wins.push(window.frames[i]);
            }
            if (wins.length > 0) return wins;
        }
    }

    return null;
}

function blurFocusedPlayerControl() {
    const active = document.activeElement;
    if (!active || !active.tagName || typeof active.blur !== 'function') return;
    const tag = active.tagName.toUpperCase();
    if (tag === 'BUTTON' || (tag === 'INPUT' && !isTextInputElement(active))) {
        active.blur();
    }
}

function startSpacePress(target, repeat) {
    if (overrideTriggeredByKey) return;

    // If we are pending (waiting to decide Tap vs Hold) and getting repeats, confirm Hold now
    if (spaceKeyPending && repeat) {
        clearTimeout(spaceTimer);
        spaceKeyPending = false;
        overrideTriggeredByKey = true;
        blurFocusedPlayerControl();
        target.play().catch(() => {}); // Force play
        triggerOverride(target, true);
        return;
    }

    // New Press
    if (!spaceKeyPending) {
        spaceKeyPending = true;
        spaceTargetVideo = target;
        // 200ms threshold for Space (quicker than mouse)
        spaceTimer = setTimeout(() => {
            spaceKeyPending = false;
            overrideTriggeredByKey = true;
            blurFocusedPlayerControl();
            if (spaceTargetVideo) {
                spaceTargetVideo.play().catch(() => {});
                triggerOverride(spaceTargetVideo, true);
            }
        }, 200);
    }
}

function endSpacePress() {
    if (!spaceKeyPending && !overrideTriggeredByKey) return false;

    const target = spaceTargetVideo || getSpaceTargetVideo();
    spaceTargetVideo = null;

    if (spaceKeyPending) {
        // Released before timer -> TAP
        clearTimeout(spaceTimer);
        spaceKeyPending = false;

        // Toggle Play/Pause only on the target video
        if (target) {
            if (!target.paused) {
                target.pause();
            } else {
                target.play().catch(() => {});
            }
        }
    } else if (overrideTriggeredByKey) {
        // Released after Hold -> Stop Override
        overrideTriggeredByKey = false;
        const videos = Array.from(attachedVideos);
        videos.forEach(v => triggerOverride(v, false));
    }
    return true;
}

function postToBridgeWindows(windows, payload) {
    if (!windows) return;
    for (let i = 0; i < windows.length; i++) {
        try {
            if (windows[i] && typeof windows[i].postMessage === 'function') {
                windows[i].postMessage(payload, '*');
            }
        } catch (err) {}
    }
}

function cancelSpacePress() {
    if (spaceKeyPending) {
        clearTimeout(spaceTimer);
        spaceKeyPending = false;
    }
    if (overrideTriggeredByKey) {
        overrideTriggeredByKey = false;
        const videos = Array.from(attachedVideos);
        videos.forEach(v => triggerOverride(v, false));
    }
    spaceTargetVideo = null;
    if (spaceBridgedWindows) {
        postToBridgeWindows(spaceBridgedWindows, { source: '414-vsc-space-bridge', action: 'cancel' });
        spaceBridgedWindows = null;
    }
}

window.addEventListener('message', (e) => {
    if (isGloballyDisabled || !isInitialized) return;
    const data = e && e.data;
    if (!data) return;

    if (data.source === '414-vsc-fullscreen-sync') {
        const nextSuppressed = Boolean(data.suppressed);
        if (isSuppressedByParentFrame !== nextSuppressed) {
            isSuppressedByParentFrame = nextSuppressed;
            invalidateFullFrameCache();
            const vw = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0;
            const vh = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;
            syncChildIframeSuppression(getExclusiveFullFrameState(vw, vh, false));
            handleViewportActivity();
        }
        return;
    }

    if (data.source !== '414-vsc-space-bridge') return;

    if (data.action === 'keydown') {
        let target = spaceTargetVideo || getSpaceTargetVideo();
        if (!target) {
            const videos = Array.from(attachedVideos);
            target = videos.find(v => v && v.isConnected && v.nodeName === 'VIDEO' && !v.paused) ||
                     videos.find(v => v && v.isConnected && v.nodeName === 'VIDEO');
        }
        if (target) startSpacePress(target, !!data.repeat);
    } else if (data.action === 'keyup') {
        endSpacePress();
    } else if (data.action === 'cancel') {
        cancelSpacePress();
    }
});

window.addEventListener('blur', (e) => {
    if (e && e.target !== window) return;
    cancelSpacePress();
});

document.addEventListener('mousedown', (e) => {
    lastFocusWasKeyboard = false;
    if (isGloballyDisabled || !isInitialized) return;

    // 0. Track whether the user clicked into a video or clicked elsewhere (e.g. text input or page background)
    if (isTypingOrEditing(e)) {
        activeClickedVideo = null;
        userClickedOutsideVideo = true;
        return;
    }

    const hostEl = (e.target && typeof e.target.closest === 'function') ? e.target.closest('.vsc-controller-host') : null;
    if (hostEl) {
        if (hostEl._vscVideo) {
            activeClickedVideo = hostEl._vscVideo;
            userClickedOutsideVideo = false;
        }
        return;
    }

    if (attachedVideos.size === 0) {
        activeClickedVideo = null;
        userClickedOutsideVideo = true;
        return;
    }

    const videos = Array.from(attachedVideos);
    const targetVideo = videos.find(video => {
        if (!video || !video.isConnected) return false;
        if (e.target === video) return true;
        if (video.closest && video.closest('[inert], .x-tweet-blocked')) return false;
        const rect = video.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        return (
            e.clientX >= rect.left && e.clientX <= rect.right &&
            e.clientY >= rect.top && e.clientY <= rect.bottom
        );
    });

    activeClickedVideo = targetVideo || null;
    userClickedOutsideVideo = !targetVideo;

    // 1. Basic Filters for Hold-to-Override: Ignore non-left clicks, non-video clicks, interactive controls, or links
    if (e.button !== 0 || !targetVideo) return;

    const excludedRoles = ['button', 'slider', 'menu', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'switch', 'checkbox', 'radio', 'progressbar'];
    const roleSelector = excludedRoles.map(role => `[role="${role}"]`).join(',');

    if (
        e.target.tagName === 'BUTTON' ||
        e.target.tagName === 'INPUT' ||
        e.target.closest('a') ||
        e.target.closest(roleSelector) ||
        e.target.closest('[aria-label="Volume slider"]')
    ) {
        // Size-based exclusion
        const excludedEl = e.target.closest(roleSelector) || e.target.closest('button');
        if (excludedEl) {
             const rect = excludedEl.getBoundingClientRect();
             // Allow triggering on large overlays (likely video surfaces)
             if (rect.width > 300 && rect.height > 300) {
                 // Proceed
             } else {
                 return; // Real button
             }
        } else {
             return; // Other excluded type
        }
    }

    // Delay activation to distinguish click vs hold
    const delayMs = 500;

    const timerId = setTimeout(() => {
        overrideTriggeredByMouse = true;
        shouldSuppressClick = true; // Prepare to kill the click
        triggerOverride(targetVideo, true);
    }, delayMs);

    const onRelease = (e) => {
         // Blur Event
         if (e && e.type === 'blur' && e.target !== window) {
             return;
         }

             // Ignore mouseleave events from child elements of the document
             if (e && e.type === 'mouseleave' && e.target !== document && e.target !== document.documentElement) {
                 return;
             }

             clearTimeout(timerId);

             if (overrideTriggeredByMouse) {
                 overrideTriggeredByMouse = false;

                 // Strategy: Allow mouseup to propagate (fixes UI stickiness)
                 // But FORCE video to play if the site paused it (fixes pause bug)
                 setTimeout(() => {
                     if (targetVideo.paused && !targetVideo.ended) {
                         targetVideo.play().catch(() => {});
                     }
                 }, 50); // Small delay to let site's mouseup handler run first

                 // Don't disable if key is holding
                 if (!overrideTriggeredByKey) {
                     triggerOverride(targetVideo, false);
                 }

                 // we still suppress the following click just in case
                 setTimeout(() => shouldSuppressClick = false, 100);
             }

             // Clean up all listeners
             document.removeEventListener('mouseup', onRelease, true);
             document.removeEventListener('dragend', onRelease, true);
             document.removeEventListener('mouseleave', onRelease, true);
             window.removeEventListener('blur', onRelease, true);
             document.removeEventListener('mousemove', onMouseMoveCheck, true);
        };

    // Dead Man's Switch: If mouse moves and buttons are 0, we missed the release.
    const onMouseMoveCheck = (e) => {
        if (e.buttons === 0) {
            onRelease(e);
        }
    };

    document.addEventListener('mouseup', onRelease, true);
    document.addEventListener('dragend', onRelease, true);
    document.addEventListener('mouseleave', onRelease, true); // Fail-safe: mouse leaves window
    window.addEventListener('blur', onRelease, true); // Fail-safe: alt-tab
    document.addEventListener('mousemove', onMouseMoveCheck, true); // Dead Man's Switch for drags
}, true); // Capture

window.addEventListener('click', (e) => {
    if (shouldSuppressClick) {
        e.stopImmediatePropagation();
        e.preventDefault();
        shouldSuppressClick = false;
        debugLog('Suppressed Click after Hold');
    }
}, true);

// Attach Spacebar handlers on window in capture phase (at document_start) so we run BEFORE
// site-level window/document capture listeners (such as Crunchyroll's rapid play/pause toggle on repeat).
window.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' || (typeof e.key === 'string' && e.key.startsWith('Arrow'))) {
        lastFocusWasKeyboard = true;
    }

    if (isGloballyDisabled || !isInitialized) return;

    // Space bar check
    if (e.code === 'Space') {
        if (isTypingOrEditing(e)) {
            cancelSpacePress();
            return;
        }

        const target = spaceTargetVideo || getSpaceTargetVideo();
        const bridgeWins = !target ? (spaceBridgedWindows || getCrunchyrollBridgeWindows()) : null;

        if (!target && !bridgeWins) return;

        if (isInteractiveControlFocused(e, target)) {
            cancelSpacePress();
            return;
        }

        // HIJACK: Stop site from seeing Space when controlling the target video or bridged player iframe
        e.stopImmediatePropagation();
        e.preventDefault();

        if (bridgeWins) {
            spaceBridgedWindows = bridgeWins;
            blurFocusedPlayerControl();
            postToBridgeWindows(bridgeWins, {
                source: '414-vsc-space-bridge',
                action: 'keydown',
                repeat: !!e.repeat
            });
            return;
        }

        startSpacePress(target, !!e.repeat);
    }
}, true); // Capture

window.addEventListener('keypress', (e) => {
    if (isGloballyDisabled || !isInitialized) return;
    if (e.code === 'Space' && (spaceKeyPending || overrideTriggeredByKey || spaceBridgedWindows)) {
        e.stopImmediatePropagation();
        e.preventDefault();
    }
}, true); // Capture

window.addEventListener('keyup', (e) => {
    if (isGloballyDisabled || !isInitialized) return;

    if (e.code === 'Space') {
        if (isTypingOrEditing(e)) {
            cancelSpacePress();
            return;
        }

        if (spaceBridgedWindows) {
            e.stopImmediatePropagation();
            e.preventDefault();
            postToBridgeWindows(spaceBridgedWindows, {
                source: '414-vsc-space-bridge',
                action: 'keyup'
            });
            spaceBridgedWindows = null;
            return;
        }

        if (!spaceKeyPending && !overrideTriggeredByKey) return;

        // Stop propagation for Space only when we managed the press
        e.stopImmediatePropagation();
        e.preventDefault();

        endSpacePress();
    }
}, true); // Capture


// Logic to guess anchor
function tryAnchor(video) {
    // If we have a recent interaction (< 2s)
    if (lastInteraction.element && (Date.now() - lastInteraction.time < 2000)) {
        const isInvisible = (video.nodeName === 'AUDIO' || (video.offsetWidth === 0 && video.offsetHeight === 0));
        // Also check if video is playing?

        if (isInvisible) {
            debugLog('Anchoring invisible controller to:', lastInteraction.element);
            videoAnchors.set(video, lastInteraction.element);
        }
    }
}

function createBtn(text, onClick) {
    const btn = document.createElement('button');
    btn.className = 'vsc-btn';
    btn.textContent = text;
    // Prevent focus stealing / native click propagation
    btn.addEventListener('mousedown', (e) => e.preventDefault());
    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        e.preventDefault();
        onClick();
    });
    return btn;
}

function updateSpeed(video, diff, reset = false, targetValue = null) {
    let newRate;
    if (reset) {
        newRate = targetValue || 1.0;
    } else if (targetValue !== null) {
        newRate = targetValue;
    } else {
        newRate = Math.max(0.1, Math.min(16, video.playbackRate + diff));
    }

    const finalRate = parseFloat(newRate.toFixed(2));
    video.playbackRate = finalRate;
    syncVideoSpeedDisplay(video);

    // Update our target so we don't fight ourselves
    videoTargetSpeeds.set(video, finalRate);

    // Save speed to storage (Persistence)
    if (currentConfig.options.rememberSpeed && isExtValid()) {
        const hostname = window.location.hostname;
        chrome.storage.local.get([VSC_STORAGE_KEYS.SITE_SPEEDS], (result) => {
            if (chrome.runtime.lastError || !isExtValid()) return;
            const siteSpeeds = result[VSC_STORAGE_KEYS.SITE_SPEEDS] || {};
            siteSpeeds[hostname] = finalRate;
            chrome.storage.local.set({ [VSC_STORAGE_KEYS.SITE_SPEEDS]: siteSpeeds });
        });
    }
}

// -----------------------------------------------------------------------------
// SHORTCUTS (Configurable)
// -----------------------------------------------------------------------------
function handleKeyDown(e) {
    if (isTypingOrEditing(e)) {
        return;
    }
    
    const selector = currentConfig.options.audio ? 'video, audio' : 'video';
    const videos = Array.from(document.querySelectorAll(selector));
    // Prioritize playing, then active/anchored
    let target = null;

    // 1. Priority: Fullscreen / CSS Full-Frame
    const fsElement = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsElement) {
         if (fsElement.nodeName === 'VIDEO' || (currentConfig.options.audio && fsElement.nodeName === 'AUDIO')) {
             target = fsElement;
         } else {
             const vw = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0;
             const vh = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;
             const exclusive = getExclusiveFullFrameState(vw, vh, false);
             if (exclusive.active && exclusive.video && isNodeInsideComposed(fsElement, exclusive.video)) {
                 target = exclusive.video;
             } else {
                 target = videos.find(v => isNodeInsideComposed(fsElement, v) && (v.nodeName !== 'VIDEO' || isVideoVisibleOnScreen(v))) ||
                     videos.find(v => isNodeInsideComposed(fsElement, v));
             }
         }
    }
    if (!target) {
        const vw = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0;
        const vh = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;
        const exclusive = getExclusiveFullFrameState(vw, vh, false);
        if (exclusive.active && exclusive.video) {
            target = exclusive.video;
        }
    }

    // 2. Playing
    if (!target) {
        target = videos.find(v => !v.paused);
    }

    // 3. Visible / Anchored
    if (!target) {
        // Find visible or anchored video
        target = videos.find(v => {
            if (v.nodeName === 'VIDEO') return isVideoVisibleOnScreen(v);
            if (videoAnchors.has(v)) {
                const anchor = videoAnchors.get(v);
                return isElementVisibleOnScreen(anchor);
            }
            return false;
        });
    }
    if (!target && videos.length > 0) target = videos[0];

    if (!target) return;

    const key = e.key.toLowerCase();

    const shortcut = currentConfig.shortcuts.find(s => s.key.toLowerCase() === key);
    if (!shortcut) return;

    if (shortcut.id === 'toggle') {
        activeHosts.forEach(h => h.classList.toggle('vsc-hidden'));
        if (document.body) document.body.classList.toggle('vsc-global-hidden');
    }
    else if (shortcut.id === 'decrease') {
        updateSpeed(target, -shortcut.value);
    }
    else if (shortcut.id === 'increase') {
        updateSpeed(target, +shortcut.value);
    }
    else if (shortcut.id === 'rewind') {
        target.currentTime -= shortcut.value;
    }
    else if (shortcut.id === 'advance') {
        target.currentTime += shortcut.value;
    }
    else if (shortcut.id === 'reset') {
        updateSpeed(target, 0, true, shortcut.value);
    }
    else if (shortcut.id === 'preferred') {
        updateSpeed(target, 0, false, shortcut.value);
    }
}

// Start
checkBlacklistAndInit();

if (typeof window !== 'undefined') {
    window.VSC = {
        updateSpeed,
        VSC_STORAGE_KEYS,
        DEFAULT_VSC_OPTIONS,
        checkBlacklistAndInit,
        getElementVisibilityInfo,
        isElementVisibleOnScreen,
        isVideoVisibleOnScreen,
        isTypingOrEditing,
        isInteractiveControlFocused,
        getSpaceTargetVideo,
        getExclusiveFullFrameState,
        isVideoOccluded,
        isInsideFullViewportOverlay,
        invalidateFullFrameCache,
        syncVideoSpeedDisplay,
        triggerOverride,
        getLiveStreamState,
        evaluateLiveStreamAutoReset,
        resetVideoLiveState,
        isMouseOverrideActive: () => overrideTriggeredByMouse,
        isKeyOverrideActive: () => overrideTriggeredByKey
    };
}

// Storage Listener for Real-Time Updates
if (isExtValid()) {
    chrome.storage.onChanged.addListener((changes, namespace) => {
        if (namespace !== 'local') return;
        if (!isExtValid()) return;

        // 1. Master Switch & Visibility Updates
        if (changes[VSC_STORAGE_KEYS.GLOBAL_MASTER_SWITCH] || changes[VSC_STORAGE_KEYS.IS_ENABLED] || changes[VSC_STORAGE_KEYS.VISIBLE]) {
            checkBlacklistAndInit();
        }

        // 2. Options Update (Speed, Opacity, etc.)
        if (changes[VSC_STORAGE_KEYS.OPTIONS]) {
            currentConfig.options = { ...currentConfig.options, ...changes[VSC_STORAGE_KEYS.OPTIONS].newValue };      
            // Apply immediate visual effects?
            // Opacity / Display default
            activeHosts.forEach(host => {
                if (host.shadowRoot) {
                    const wrapper = host.shadowRoot.querySelector('.vsc-controller');
                    if (wrapper) wrapper.style.opacity = currentConfig.options.hideDefault ? '0' : currentConfig.options.opacity;
                    // Background update requires re-render of style or direct manipulation
                    // wrapper.style.background = `rgba(0, 0, 0, ${currentConfig.options.opacity})`;
                }
            });
        }

        // 3. Blacklist Update
        if (changes[VSC_STORAGE_KEYS.BLACKLIST]) {
            if (isInitialized) {
                    checkBlacklistAndInit(); 

                    const hostname = window.location.hostname;
                    const newBlacklist = changes[VSC_STORAGE_KEYS.BLACKLIST].newValue || '';
                    let isBlacklisted = false;
                    
                    deinit();
                    checkBlacklistAndInit();
            } else {
                checkBlacklistAndInit();
            }
        }
    });
}
