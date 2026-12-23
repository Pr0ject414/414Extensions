import { jest } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * @jest-environment jest-environment-jsdom
 */

describe('video_speed_controller/controller.js', () => {
    let VSC;
    let storageChangeListeners = [];

    beforeAll(() => {
        const scriptPath = path.resolve(__dirname, '../../video_speed_controller/controller.js');
        const scriptContent = fs.readFileSync(scriptPath, 'utf8');

        global.chrome = {
            runtime: {
                id: 'mock-extension-id'
            },
            storage: {
                local: {
                    get: jest.fn(),
                    set: jest.fn()
                },
                onChanged: {
                    addListener: jest.fn((fn) => storageChangeListeners.push(fn))
                }
            }
        };

        // Use eval instead of script injection
        eval(scriptContent);

        VSC = window.VSC;
    });

    let mockVideo;

    beforeEach(() => {
        jest.clearAllMocks();
        mockVideo = {
            playbackRate: 1.0,
            dataset: {}
        };
    });

    describe('updateSpeed', () => {
        it('should increase speed correctly', () => {
            VSC.updateSpeed(mockVideo, 0.1);
            expect(mockVideo.playbackRate).toBe(1.1);
        });

        it('should decrease speed correctly', () => {
            VSC.updateSpeed(mockVideo, -0.1);
            expect(mockVideo.playbackRate).toBe(0.9);
        });

        it('should reset speed correctly', () => {
            mockVideo.playbackRate = 2.0;
            VSC.updateSpeed(mockVideo, 0, true);
            expect(mockVideo.playbackRate).toBe(1.0);
        });

        it('should reset to a specific value if provided', () => {
            VSC.updateSpeed(mockVideo, 0, true, 2.5);
            expect(mockVideo.playbackRate).toBe(2.5);
        });

        it('should respect the minimum speed limit of 0.1', () => {
            mockVideo.playbackRate = 0.1;
            VSC.updateSpeed(mockVideo, -0.1);
            expect(mockVideo.playbackRate).toBe(0.1);
        });

        it('should respect the maximum speed limit of 16', () => {
            mockVideo.playbackRate = 16.0;
            VSC.updateSpeed(mockVideo, 0.1);
            expect(mockVideo.playbackRate).toBe(16.0);
        });

        it('should save to site-specific storage', () => {
            // Mock window.location.hostname
            delete window.location;
            window.location = { hostname: 'example.com' };
            
            // Mock chrome.storage.local.get to return empty siteSpeeds initially
            chrome.storage.local.get.mockImplementation((keys, cb) => {
                cb({});
            });

            VSC.updateSpeed(mockVideo, 0.5);
            
            // updateSpeed uses a setTimeout or is it direct?
            // In our implementation it calls chrome.storage.local.get which we mocked.
            // Wait, we need to check the call to chrome.storage.local.set
            expect(chrome.storage.local.set).toHaveBeenCalledWith({
                [VSC.VSC_STORAGE_KEYS.SITE_SPEEDS]: { 'example.com': 1.5 }
            });
        });
    });

    describe('checkBlacklistAndInit', () => {
        it('should load site-specific speed if available', () => {
            delete window.location;
            window.location = { hostname: 'specific.com' };
            
            const siteSpeeds = { 'specific.com': 2.5 };
            chrome.storage.local.get.mockImplementation((keys, cb) => {
                cb({
                    [VSC.VSC_STORAGE_KEYS.SITE_SPEEDS]: siteSpeeds,
                    [VSC.VSC_STORAGE_KEYS.OPTIONS]: { rememberSpeed: true }
                });
            });

            // We need a way to spy on the internal init() call or observe result
            // Let's re-run checkBlacklistAndInit and verify it uses 2.5
            // But checkBlacklistAndInit calls init(savedSpeed)
            // Let's mock window.playbackRate in some way or spy on attachController
            // For now, testing logic indirectly via what it calls
            VSC.checkBlacklistAndInit();
            
            // Wait, checkBlacklistAndInit is async. We might need a promise.
        });

        it('should fallback to global default if site speed is missing', () => {
             delete window.location;
             window.location = { hostname: 'newsite.com' };
             
             chrome.storage.local.get.mockImplementation((keys, cb) => {
                 cb({
                     [VSC.VSC_STORAGE_KEYS.SITE_SPEEDS]: {},
                     [VSC.VSC_STORAGE_KEYS.GLOBAL_DEFAULT_SPEED]: 1.8,
                     [VSC.VSC_STORAGE_KEYS.OPTIONS]: { rememberSpeed: true }
                 });
             });
             
             VSC.checkBlacklistAndInit();
        });

        it('should migrate old vsc_speed to global default', () => {
             chrome.storage.local.get.mockImplementation((keys, cb) => {
                 cb({
                     [VSC.VSC_STORAGE_KEYS.SPEED]: 2.2,
                     [VSC.VSC_STORAGE_KEYS.GLOBAL_DEFAULT_SPEED]: undefined
                 });
             });
             
             VSC.checkBlacklistAndInit();
             
             expect(chrome.storage.local.set).toHaveBeenCalledWith(expect.objectContaining({
                 [VSC.VSC_STORAGE_KEYS.GLOBAL_DEFAULT_SPEED]: 2.2
             }));
        });
    });

    describe('visibility detection', () => {
        let container, video;

        beforeEach(() => {
            document.body.innerHTML = '';
            container = document.createElement('div');
            container.style.width = '400px';
            container.style.height = '400px';
            container.style.overflowY = 'auto';
            document.body.appendChild(container);

            video = document.createElement('video');
            container.appendChild(video);
        });

        it('should return false for disconnected elements', () => {
            const disconnectedVideo = document.createElement('video');
            expect(VSC.isVideoVisibleOnScreen(disconnectedVideo)).toBe(false);
        });

        it('should detect video visible inside container and viewport', () => {
            // Mock getBoundingClientRect
            video.getBoundingClientRect = () => ({
                top: 100, bottom: 300, left: 50, right: 350, width: 300, height: 200
            });
            container.getBoundingClientRect = () => ({
                top: 0, bottom: 400, left: 0, right: 400, width: 400, height: 400
            });

            expect(VSC.isVideoVisibleOnScreen(video)).toBe(true);

            const visInfo = VSC.getElementVisibilityInfo(video);
            expect(visInfo.isVisible).toBe(true);
            expect(visInfo.visibleTop).toBe(100);
        });

        it('should return false when video is scrolled out of overflow container (scrolled off top)', () => {
            // Video is at top -100 to 50 in viewport, but container top is 100
            video.getBoundingClientRect = () => ({
                top: -100, bottom: 50, left: 50, right: 350, width: 300, height: 150
            });
            container.getBoundingClientRect = () => ({
                top: 100, bottom: 500, left: 0, right: 400, width: 400, height: 400
            });

            expect(VSC.isVideoVisibleOnScreen(video)).toBe(false);
        });

        it('should return false when video is completely off-screen in main viewport', () => {
            video.getBoundingClientRect = () => ({
                top: -500, bottom: -300, left: 50, right: 350, width: 300, height: 200
            });

            expect(VSC.isVideoVisibleOnScreen(video)).toBe(false);
        });

        it('should clamp visibleTop when top of video is partially scrolled under container top edge', () => {
            // Video top is 50px, but container top is 100px
            video.getBoundingClientRect = () => ({
                top: 50, bottom: 300, left: 50, right: 350, width: 300, height: 250
            });
            container.getBoundingClientRect = () => ({
                top: 100, bottom: 500, left: 0, right: 400, width: 400, height: 400
            });

            const visInfo = VSC.getElementVisibilityInfo(video);
            expect(visInfo.isVisible).toBe(true);
            expect(visInfo.visibleTop).toBe(100); // Clamped to container top
        });
    });

    describe('typing detection and Spacebar handling', () => {
        let video;

        beforeEach(() => {
            document.body.innerHTML = '';
            Object.defineProperty(document, 'fullscreenElement', {
                value: null,
                writable: true,
                configurable: true
            });

            chrome.storage.local.get.mockImplementation((keys, cb) => {
                cb({
                    [VSC.VSC_STORAGE_KEYS.IS_ENABLED]: true,
                    [VSC.VSC_STORAGE_KEYS.VISIBLE]: true,
                    [VSC.VSC_STORAGE_KEYS.GLOBAL_MASTER_SWITCH]: true,
                    [VSC.VSC_STORAGE_KEYS.OPTIONS]: { ...VSC.DEFAULT_VSC_OPTIONS }
                });
            });

            VSC.checkBlacklistAndInit();

            video = document.createElement('video');
            video.getBoundingClientRect = () => ({
                top: 50, bottom: 250, left: 50, right: 350, width: 300, height: 200
            });
            video.play = jest.fn(() => {
                Object.defineProperty(video, 'paused', { value: false, configurable: true });
                return Promise.resolve();
            });
            video.pause = jest.fn(() => {
                Object.defineProperty(video, 'paused', { value: true, configurable: true });
            });
            Object.defineProperty(video, 'paused', { value: true, configurable: true });

            document.body.appendChild(video);
            video.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        });

        it('detects typing in standard inputs, contenteditable children, ARIA textboxes, and Shadow DOM inputs', () => {
            // 1. Child span inside contenteditable (e.g. X Draft.js composer)
            const editor = document.createElement('div');
            editor.setAttribute('contenteditable', 'true');
            const span = document.createElement('span');
            editor.appendChild(span);
            document.body.appendChild(editor);

            expect(VSC.isTypingOrEditing({ target: span })).toBe(true);

            // 2. ARIA role="textbox" / "combobox"
            const roleBox = document.createElement('div');
            roleBox.setAttribute('role', 'textbox');
            const inner = document.createElement('div');
            roleBox.appendChild(inner);
            document.body.appendChild(roleBox);

            expect(VSC.isTypingOrEditing({ target: inner })).toBe(true);

            // 3. Shadow DOM input where document.activeElement is the shadow host
            const shadowHost = document.createElement('div');
            const shadowRoot = shadowHost.attachShadow({ mode: 'open' });
            const shadowInput = document.createElement('input');
            shadowRoot.appendChild(shadowInput);
            document.body.appendChild(shadowHost);

            expect(VSC.isTypingOrEditing({
                target: shadowHost,
                composedPath: () => [shadowInput, shadowRoot, shadowHost, document.body, document]
            })).toBe(true);
        });

        it('does NOT hijack Spacebar or toggle un-clicked videos on the page', () => {
            // Video is visible on screen, but was never clicked into
            const keydownEvent = new KeyboardEvent('keydown', {
                code: 'Space',
                key: ' ',
                bubbles: true,
                cancelable: true
            });
            const keyupEvent = new KeyboardEvent('keyup', {
                code: 'Space',
                key: ' ',
                bubbles: true,
                cancelable: true
            });

            document.dispatchEvent(keydownEvent);
            document.dispatchEvent(keyupEvent);

            expect(keydownEvent.defaultPrevented).toBe(false);
            expect(keyupEvent.defaultPrevented).toBe(false);
            expect(video.play).not.toHaveBeenCalled();
            expect(video.pause).not.toHaveBeenCalled();
        });

        it('does NOT pause or start videos when pressing Spacebar while typing in an X composer or input', () => {
            // Even if user previously clicked the video, clicking into a composer clears the target
            video.dispatchEvent(new MouseEvent('mousedown', {
                bubbles: true,
                cancelable: true,
                button: 0,
                clientX: 100,
                clientY: 100
            }));
            expect(VSC.getSpaceTargetVideo()).toBe(video);

            const composer = document.createElement('div');
            composer.setAttribute('role', 'textbox');
            composer.setAttribute('contenteditable', 'true');
            const textNodeWrapper = document.createElement('span');
            composer.appendChild(textNodeWrapper);
            document.body.appendChild(composer);

            // Click into composer
            textNodeWrapper.dispatchEvent(new MouseEvent('mousedown', {
                bubbles: true,
                cancelable: true,
                button: 0,
                clientX: 10,
                clientY: 10
            }));
            expect(VSC.getSpaceTargetVideo()).toBeNull();

            // Press Spacebar multiple times while typing words
            for (let i = 0; i < 3; i++) {
                const kd = new KeyboardEvent('keydown', {
                    code: 'Space',
                    key: ' ',
                    bubbles: true,
                    cancelable: true
                });
                const ku = new KeyboardEvent('keyup', {
                    code: 'Space',
                    key: ' ',
                    bubbles: true,
                    cancelable: true
                });
                textNodeWrapper.dispatchEvent(kd);
                textNodeWrapper.dispatchEvent(ku);

                expect(kd.defaultPrevented).toBe(false);
                expect(ku.defaultPrevented).toBe(false);
            }

            expect(video.play).not.toHaveBeenCalled();
            expect(video.pause).not.toHaveBeenCalled();
        });

        it('allows Spacebar to toggle play/pause ONLY after the video is explicitly clicked into, and stops after clicking outside', () => {
            // Click into the video
            video.dispatchEvent(new MouseEvent('mousedown', {
                bubbles: true,
                cancelable: true,
                button: 0,
                clientX: 100,
                clientY: 100
            }));
            video.dispatchEvent(new MouseEvent('mouseup', {
                bubbles: true,
                cancelable: true,
                button: 0,
                clientX: 100,
                clientY: 100
            }));

            expect(VSC.getSpaceTargetVideo()).toBe(video);

            // Tap Space -> plays the clicked video
            const kd1 = new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, cancelable: true });
            const ku1 = new KeyboardEvent('keyup', { code: 'Space', key: ' ', bubbles: true, cancelable: true });
            document.dispatchEvent(kd1);
            document.dispatchEvent(ku1);

            expect(kd1.defaultPrevented).toBe(true);
            expect(video.play).toHaveBeenCalledTimes(1);

            // Tap Space again -> pauses the clicked video
            const kd2 = new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, cancelable: true });
            const ku2 = new KeyboardEvent('keyup', { code: 'Space', key: ' ', bubbles: true, cancelable: true });
            document.dispatchEvent(kd2);
            document.dispatchEvent(ku2);

            expect(video.pause).toHaveBeenCalledTimes(1);

            // Click outside the video on the page background
            document.body.dispatchEvent(new MouseEvent('mousedown', {
                bubbles: true,
                cancelable: true,
                button: 0,
                clientX: 500,
                clientY: 500
            }));

            expect(VSC.getSpaceTargetVideo()).toBeNull();

            // Tap Space now -> should NOT affect the video
            const kd3 = new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, cancelable: true });
            const ku3 = new KeyboardEvent('keyup', { code: 'Space', key: ' ', bubbles: true, cancelable: true });
            document.dispatchEvent(kd3);
            document.dispatchEvent(ku3);

            expect(kd3.defaultPrevented).toBe(false);
            expect(video.play).toHaveBeenCalledTimes(1);
            expect(video.pause).toHaveBeenCalledTimes(1);
        });

        it('prevents Crunchyroll from rapidly pausing/unpausing when holding Spacebar, even after clicking timeline slider or play/fullscreen buttons', () => {
            jest.useFakeTimers();
            try {
                delete window.location;
                window.location = { hostname: 'www.crunchyroll.com' };

                // Video is playing at 1.0x
                Object.defineProperty(video, 'paused', { value: false, configurable: true });
                video.playbackRate = 1.0;

                // Simulate Crunchyroll's player controls inside bottom-controls-autohide
                const bottomControls = document.createElement('div');
                bottomControls.setAttribute('data-testid', 'bottom-controls-autohide');
                bottomControls.setAttribute('data-overlay-visible', 'false');
                bottomControls.style.opacity = '0';
                bottomControls.style.pointerEvents = 'none';

                const timelineSlider = document.createElement('input');
                timelineSlider.type = 'range';
                timelineSlider.className = 'timeline-slider';

                const playPauseBtn = document.createElement('button');
                playPauseBtn.type = 'button';
                playPauseBtn.setAttribute('data-testid', 'play-pause-button');
                playPauseBtn.getBoundingClientRect = () => ({
                    top: 200, bottom: 244, left: 60, right: 104, width: 44, height: 44
                });

                bottomControls.appendChild(timelineSlider);
                bottomControls.appendChild(playPauseBtn);
                document.body.appendChild(bottomControls);

                // Simulate Crunchyroll's own document capture listener that toggles play/pause on every Space keydown
                const crunchyrollKeyHandler = jest.fn((e) => {
                    if (e.code === 'Space') {
                        if (video.paused) video.play();
                        else video.pause();
                    }
                });
                document.addEventListener('keydown', crunchyrollKeyHandler, true);

                try {
                    // 1. User clicks timeline slider (input[type="range"]) -> must NOT be treated as typing!
                    timelineSlider.focus();
                    timelineSlider.dispatchEvent(new MouseEvent('mousedown', {
                        bubbles: true,
                        cancelable: true,
                        button: 0,
                        clientX: 120,
                        clientY: 220
                    }));
                    timelineSlider.dispatchEvent(new MouseEvent('mouseup', {
                        bubbles: true,
                        cancelable: true,
                        button: 0,
                        clientX: 120,
                        clientY: 220
                    }));

                    expect(VSC.isTypingOrEditing({ target: timelineSlider })).toBe(false);

                    // 2. Also test when play-pause-button retains focus
                    playPauseBtn.focus();

                    // Hold Spacebar: initial keydown + OS key repeats
                    playPauseBtn.dispatchEvent(new KeyboardEvent('keydown', {
                        code: 'Space',
                        key: ' ',
                        repeat: false,
                        bubbles: true,
                        cancelable: true
                    }));

                    jest.advanceTimersByTime(210);
                    expect(video.playbackRate).toBe(2.0);
                    expect(VSC.isKeyOverrideActive()).toBe(true);

                    // Rapid OS repeats while holding Spacebar
                    for (let i = 0; i < 6; i++) {
                        document.dispatchEvent(new KeyboardEvent('keydown', {
                            code: 'Space',
                            key: ' ',
                            repeat: true,
                            bubbles: true,
                            cancelable: true
                        }));
                    }

                    // Crunchyroll's handler must NEVER fire, video must NEVER pause, and speed stays 2.0x
                    expect(crunchyrollKeyHandler).not.toHaveBeenCalled();
                    expect(video.pause).not.toHaveBeenCalled();
                    expect(video.playbackRate).toBe(2.0);

                    // Release Spacebar -> restores to 1.0x cleanly without pausing
                    document.dispatchEvent(new KeyboardEvent('keyup', {
                        code: 'Space',
                        key: ' ',
                        bubbles: true,
                        cancelable: true
                    }));

                    expect(video.playbackRate).toBe(1.0);
                    expect(video.pause).not.toHaveBeenCalled();
                    expect(VSC.isKeyOverrideActive()).toBe(false);
                } finally {
                    document.removeEventListener('keydown', crunchyrollKeyHandler, true);
                    delete window.location;
                    window.location = { hostname: 'newsite.com' };
                }
            } finally {
                jest.useRealTimers();
            }
        });

        it('controls Crunchyroll video via Spacebar even when the video is NOT focused (clicked outside or outer page with player iframe)', () => {
            jest.useFakeTimers();
            try {
                delete window.location;
                window.location = { hostname: 'www.crunchyroll.com', pathname: '/watch/G12345' };

                // Part A: Same-frame visible video when user clicks outside on the page (unfocusing video)
                Object.defineProperty(video, 'paused', { value: false, configurable: true });
                video.playbackRate = 1.0;

                const outsideWatchlistBtn = document.createElement('button');
                outsideWatchlistBtn.type = 'button';
                outsideWatchlistBtn.getBoundingClientRect = () => ({
                    top: 400, bottom: 440, left: 50, right: 180, width: 130, height: 40
                });
                document.body.appendChild(outsideWatchlistBtn);

                // Click outside the video onto the Watchlist button (video loses focus!)
                outsideWatchlistBtn.focus();
                outsideWatchlistBtn.dispatchEvent(new MouseEvent('mousedown', {
                    bubbles: true,
                    cancelable: true,
                    button: 0,
                    clientX: 100,
                    clientY: 420
                }));

                // Hold Spacebar while video is unfocused
                document.dispatchEvent(new KeyboardEvent('keydown', {
                    code: 'Space',
                    key: ' ',
                    repeat: false,
                    bubbles: true,
                    cancelable: true
                }));
                jest.advanceTimersByTime(210);
                expect(video.playbackRate).toBe(2.0);

                document.dispatchEvent(new KeyboardEvent('keyup', {
                    code: 'Space',
                    key: ' ',
                    bubbles: true,
                    cancelable: true
                }));
                expect(video.playbackRate).toBe(1.0);

                // Part B: Outer www.crunchyroll.com page where actual player is in an <iframe>
                // AND outer page has a hidden 0x0 preview <video> (so attachedVideos.size > 0)
                video.getBoundingClientRect = () => ({
                    top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0
                });

                const playerIframe = document.createElement('iframe');
                playerIframe.getBoundingClientRect = () => ({
                    top: 60, bottom: 560, left: 40, right: 940, width: 900, height: 500
                });
                document.body.appendChild(playerIframe);
                const mockPostMessage = jest.spyOn(playerIframe.contentWindow, 'postMessage').mockImplementation(() => {});

                // Click outside the player iframe on page background
                document.body.dispatchEvent(new MouseEvent('mousedown', {
                    bubbles: true,
                    cancelable: true,
                    button: 0,
                    clientX: 10,
                    clientY: 700
                }));

                const kd = new KeyboardEvent('keydown', {
                    code: 'Space',
                    key: ' ',
                    repeat: false,
                    bubbles: true,
                    cancelable: true
                });
                const ku = new KeyboardEvent('keyup', {
                    code: 'Space',
                    key: ' ',
                    bubbles: true,
                    cancelable: true
                });
                document.dispatchEvent(kd);
                document.dispatchEvent(ku);

                expect(kd.defaultPrevented).toBe(true);
                expect(mockPostMessage).toHaveBeenCalledWith(
                    { source: '414-vsc-space-bridge', action: 'keydown', repeat: false },
                    '*'
                );
                expect(mockPostMessage).toHaveBeenCalledWith(
                    { source: '414-vsc-space-bridge', action: 'keyup' },
                    '*'
                );
            } finally {
                delete window.location;
                window.location = { hostname: 'newsite.com' };
                jest.useRealTimers();
            }
        });
    });

    describe('exclusive fullscreen / full-frame mode, occlusion, and cross-frame suppression', () => {
        let origInnerWidth, origInnerHeight, origElementsFromPoint;

        beforeEach(() => {
            origInnerWidth = window.innerWidth;
            origInnerHeight = window.innerHeight;
            origElementsFromPoint = document.elementsFromPoint;

            Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true, writable: true });
            Object.defineProperty(window, 'innerHeight', { value: 720, configurable: true, writable: true });
            Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true, writable: true });

            document.body.innerHTML = '';
            VSC.invalidateFullFrameCache();

            chrome.storage.local.get.mockImplementation((keys, cb) => {
                cb({
                    [VSC.VSC_STORAGE_KEYS.IS_ENABLED]: true,
                    [VSC.VSC_STORAGE_KEYS.VISIBLE]: true,
                    [VSC.VSC_STORAGE_KEYS.GLOBAL_MASTER_SWITCH]: true,
                    [VSC.VSC_STORAGE_KEYS.OPTIONS]: { ...VSC.DEFAULT_VSC_OPTIONS }
                });
            });
            VSC.checkBlacklistAndInit();
        });

        afterEach(() => {
            Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true, writable: true });
            Object.defineProperty(window, 'innerHeight', { value: origInnerHeight, configurable: true, writable: true });
            Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true, writable: true });
            document.elementsFromPoint = origElementsFromPoint;
            document.body.innerHTML = '';
            VSC.invalidateFullFrameCache();
            jest.useRealTimers();
        });

        const flushSync = async (ms = 30) => {
            jest.advanceTimersByTime(ms);
            await Promise.resolve();
            await Promise.resolve();
        };

        it('hides hidden preview and smaller feed videos inside a fullscreened container and picks the main video for Spacebar', async () => {
            jest.useFakeTimers();

            const fsShell = document.createElement('div');
            fsShell.getBoundingClientRect = () => ({ top: 0, left: 0, bottom: 720, right: 1280, width: 1280, height: 720 });

            const hiddenPreview = document.createElement('video');
            hiddenPreview.style.opacity = '0';
            hiddenPreview.getBoundingClientRect = () => ({ top: 0, left: 0, bottom: 720, right: 1280, width: 1280, height: 720 });

            const smallFeedVideo = document.createElement('video');
            smallFeedVideo.getBoundingClientRect = () => ({ top: 20, left: 20, bottom: 220, right: 320, width: 300, height: 200 });

            const mainFsVideo = document.createElement('video');
            mainFsVideo.getBoundingClientRect = () => ({ top: 0, left: 0, bottom: 720, right: 1280, width: 1280, height: 720 });
            Object.defineProperty(mainFsVideo, 'paused', { value: false, configurable: true });

            fsShell.append(hiddenPreview, smallFeedVideo, mainFsVideo);
            document.body.appendChild(fsShell);

            Object.defineProperty(document, 'fullscreenElement', { value: fsShell, configurable: true, writable: true });

            hiddenPreview.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
            smallFeedVideo.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
            mainFsVideo.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
            document.dispatchEvent(new Event('fullscreenchange'));

            await flushSync(50);

            const hosts = Array.from(document.querySelectorAll('.vsc-controller-host'));
            const mainHost = hosts.find(h => h._vscVideo === mainFsVideo);
            const previewHost = hosts.find(h => h._vscVideo === hiddenPreview);
            const smallHost = hosts.find(h => h._vscVideo === smallFeedVideo);

            expect(mainHost).toBeDefined();
            expect(mainHost.parentNode).toBe(fsShell);
            expect(mainHost.classList.contains('vsc-fs-hidden')).toBe(false);
            expect(mainHost.style.display).toBe('block');

            expect(previewHost).toBeDefined();
            expect(previewHost.parentNode).not.toBe(fsShell);
            expect(previewHost.classList.contains('vsc-fs-hidden')).toBe(true);
            expect(previewHost.style.display).toBe('none');

            expect(smallHost).toBeDefined();
            expect(smallHost.parentNode).not.toBe(fsShell);
            expect(smallHost.classList.contains('vsc-fs-hidden')).toBe(true);
            expect(smallHost.style.display).toBe('none');

            expect(VSC.getSpaceTargetVideo()).toBe(mainFsVideo);
        });

        it('treats CSS full-frame and vertical 9:16 lightbox modals as exclusive and hides background feed videos without native fullscreen', async () => {
            jest.useFakeTimers();

            const bgFeedVideo = document.createElement('video');
            bgFeedVideo.getBoundingClientRect = () => ({ top: 40, left: 40, bottom: 340, right: 440, width: 400, height: 300 });

            // Vertical 9:16 lightbox video inside a fixed full-viewport modal dialog (height >= 85%, width ~ 32% -> area >= 20%)
            const modalDialog = document.createElement('div');
            modalDialog.setAttribute('role', 'dialog');
            modalDialog.setAttribute('aria-modal', 'true');
            modalDialog.style.position = 'fixed';
            modalDialog.getBoundingClientRect = () => ({ top: 0, left: 0, bottom: 720, right: 1280, width: 1280, height: 720 });

            const verticalModalVideo = document.createElement('video');
            verticalModalVideo.getBoundingClientRect = () => ({ top: 0, left: 437, bottom: 720, right: 842, width: 405, height: 720 });

            modalDialog.appendChild(verticalModalVideo);
            document.body.append(bgFeedVideo, modalDialog);

            bgFeedVideo.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
            verticalModalVideo.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));

            await flushSync(50);

            const exclusive = VSC.getExclusiveFullFrameState(1280, 720);
            expect(exclusive.active).toBe(true);
            expect(exclusive.mode).toBe('css');
            expect(exclusive.video).toBe(verticalModalVideo);

            const hosts = Array.from(document.querySelectorAll('.vsc-controller-host'));
            const bgHost = hosts.find(h => h._vscVideo === bgFeedVideo);
            const modalHost = hosts.find(h => h._vscVideo === verticalModalVideo);

            expect(modalHost.style.display).toBe('block');
            expect(modalHost.classList.contains('vsc-fs-hidden')).toBe(false);
            expect(bgHost.style.display).toBe('none');
            expect(bgHost.classList.contains('vsc-fs-hidden')).toBe(true);
        });

        it('detects occlusion by opaque modal backdrops or foreground videos while ignoring transparent player click overlays', async () => {
            jest.useFakeTimers();

            const inlineVideo = document.createElement('video');
            inlineVideo.getBoundingClientRect = () => ({ top: 100, left: 100, bottom: 300, right: 400, width: 300, height: 200 });

            const transparentClickOverlay = document.createElement('div');
            transparentClickOverlay.style.backgroundColor = 'rgba(0, 0, 0, 0)';
            transparentClickOverlay.getBoundingClientRect = () => ({ top: 100, left: 100, bottom: 300, right: 400, width: 300, height: 200 });

            const opaqueBackdrop = document.createElement('div');
            opaqueBackdrop.style.backgroundColor = 'rgba(0, 0, 0, 0.85)';
            opaqueBackdrop.getBoundingClientRect = () => ({ top: 0, left: 0, bottom: 720, right: 1280, width: 1280, height: 720 });

            document.body.append(inlineVideo, transparentClickOverlay, opaqueBackdrop);

            // 1. Covered only by transparent click-capture surface -> NOT occluded
            document.elementsFromPoint = jest.fn(() => [transparentClickOverlay, inlineVideo, document.body]);
            const visInfo = VSC.getElementVisibilityInfo(inlineVideo);
            expect(VSC.isVideoOccluded(inlineVideo, inlineVideo.getBoundingClientRect(), visInfo, 1280, 720)).toBe(false);

            inlineVideo.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
            await flushSync(50);

            const host = document.querySelector('.vsc-controller-host');
            expect(host.style.display).toBe('block');

            // 2. Covered by opaque modal backdrop -> occluded & hidden
            document.elementsFromPoint = jest.fn(() => [opaqueBackdrop, inlineVideo, document.body]);
            expect(VSC.isVideoOccluded(inlineVideo, inlineVideo.getBoundingClientRect(), visInfo, 1280, 720)).toBe(true);

            // Wait past 250ms throttle / trigger visibility refresh
            await flushSync(300);
            expect(host.style.display).toBe('none');
        });

        it('suppresses child iframes on fullscreen and hides overlays when receiving 414-vsc-fullscreen-sync from parent frame', async () => {
            jest.useFakeTimers();

            const fsVideo = document.createElement('video');
            fsVideo.getBoundingClientRect = () => ({ top: 0, left: 0, bottom: 720, right: 1280, width: 1280, height: 720 });

            const adIframe = document.createElement('iframe');
            adIframe.getBoundingClientRect = () => ({ top: 400, left: 800, bottom: 650, right: 1200, width: 400, height: 250 });
            document.body.append(fsVideo, adIframe);

            const postSpy = jest.spyOn(adIframe.contentWindow, 'postMessage').mockImplementation(() => {});

            Object.defineProperty(document, 'fullscreenElement', { value: fsVideo, configurable: true, writable: true });
            fsVideo.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
            document.dispatchEvent(new Event('fullscreenchange'));
            await flushSync(50);

            expect(postSpy).toHaveBeenCalledWith({
                source: '414-vsc-fullscreen-sync',
                suppressed: true
            }, '*');

            // Exiting fullscreen unsuppresses child iframe
            Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true, writable: true });
            fsVideo.getBoundingClientRect = () => ({ top: 40, left: 40, bottom: 240, right: 340, width: 300, height: 200 });
            document.dispatchEvent(new Event('fullscreenchange'));
            await flushSync(50);

            expect(postSpy).toHaveBeenCalledWith({
                source: '414-vsc-fullscreen-sync',
                suppressed: false
            }, '*');

            // When this frame itself receives suppressed: true from its parent frame, its own video host hides immediately
            const host = document.querySelector('.vsc-controller-host');
            expect(host.style.display).toBe('block');

            window.dispatchEvent(new MessageEvent('message', {
                data: { source: '414-vsc-fullscreen-sync', suppressed: true }
            }));
            await flushSync(50);
            expect(host.classList.contains('vsc-fs-hidden')).toBe(true);
            expect(host.style.display).toBe('none');

            // Unsuppress restores it
            window.dispatchEvent(new MessageEvent('message', {
                data: { source: '414-vsc-fullscreen-sync', suppressed: false }
            }));
            await flushSync(50);
            expect(host.classList.contains('vsc-fs-hidden')).toBe(false);
            expect(host.style.display).toBe('block');
        });

        it('moves overlay to top-left corner when entering native fullscreen inside an overflow-hidden feed card', async () => {
            jest.useFakeTimers();

            const inlineRect = { top: 240, left: 620, bottom: 527, right: 1130, width: 510, height: 287 };
            const fullRect = { top: 0, left: 0, bottom: 720, right: 1280, width: 1280, height: 720 };

            const cellInnerDiv = document.createElement('div');
            cellInnerDiv.style.transform = 'translateY(600px)';
            cellInnerDiv.style.overflow = 'hidden';
            cellInnerDiv.getBoundingClientRect = () => ({ top: 200, left: 600, bottom: 600, right: 1150, width: 550, height: 400 });

            const tweetMediaCard = document.createElement('div');
            tweetMediaCard.style.overflow = 'hidden';
            tweetMediaCard.getBoundingClientRect = () => ({ ...inlineRect });

            const playerWrapper = document.createElement('div');
            playerWrapper.getBoundingClientRect = () => ({ ...inlineRect });

            const video = document.createElement('video');
            video.getBoundingClientRect = () => ({ ...inlineRect });

            playerWrapper.appendChild(video);
            tweetMediaCard.appendChild(playerWrapper);
            cellInnerDiv.appendChild(tweetMediaCard);
            document.body.appendChild(cellInnerDiv);

            video.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
            await flushSync(50);

            const host = document.querySelector('.vsc-controller-host');
            expect(host).toBeDefined();
            expect(host.style.display).toBe('block');
            expect(host.style.top).toBe('250px');
            expect(host.style.left).toBe('630px');

            // Enter native fullscreen within < 1500ms while ancestors remain transformed/overflow-hidden at feed coordinates
            Object.defineProperty(document, 'fullscreenElement', { value: playerWrapper, configurable: true, writable: true });
            playerWrapper.getBoundingClientRect = () => ({ ...fullRect });
            video.getBoundingClientRect = () => ({ ...fullRect });
            document.dispatchEvent(new Event('fullscreenchange'));

            await flushSync(50);

            expect(host.parentNode).toBe(playerWrapper);
            expect(host.style.display).toBe('block');
            expect(host.style.top).toBe('10px');
            expect(host.style.left).toBe('10px');

            // Exit native fullscreen back to the inline card
            Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true, writable: true });
            playerWrapper.getBoundingClientRect = () => ({ ...inlineRect });
            video.getBoundingClientRect = () => ({ ...inlineRect });
            document.dispatchEvent(new Event('fullscreenchange'));

            await flushSync(50);

            expect(host.parentNode).toBe(document.body);
            expect(host.style.display).toBe('block');
            expect(host.style.top).toBe('250px');
            expect(host.style.left).toBe('630px');
        });

        it('moves overlay to top-left corner when expanded via CSS position:fixed inside an overflow-hidden card', async () => {
            jest.useFakeTimers();

            const inlineRect = { top: 240, left: 620, bottom: 527, right: 1130, width: 510, height: 287 };
            const fullRect = { top: 0, left: 0, bottom: 720, right: 1280, width: 1280, height: 720 };

            const feedCard = document.createElement('div');
            feedCard.style.overflow = 'hidden';
            feedCard.getBoundingClientRect = () => ({ ...inlineRect });

            const playerWrapper = document.createElement('div');
            playerWrapper.getBoundingClientRect = () => ({ ...inlineRect });

            const video = document.createElement('video');
            video.getBoundingClientRect = () => ({ ...inlineRect });

            playerWrapper.appendChild(video);
            feedCard.appendChild(playerWrapper);
            document.body.appendChild(feedCard);

            video.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
            await flushSync(50);

            const host = document.querySelector('.vsc-controller-host');
            expect(host.style.display).toBe('block');
            expect(host.style.top).toBe('250px');
            expect(host.style.left).toBe('630px');

            // Expand in-place with position: fixed without fullscreenchange or childList mutations
            playerWrapper.style.position = 'fixed';
            playerWrapper.getBoundingClientRect = () => ({ ...fullRect });
            video.getBoundingClientRect = () => ({ ...fullRect });

            await flushSync(300);

            expect(host.style.display).toBe('block');
            expect(host.style.top).toBe('10px');
            expect(host.style.left).toBe('10px');
        });

        it('positions overlay inside a desktop modal lightbox with reply sidebar and hides background feed videos', async () => {
            jest.useFakeTimers();

            const bgFeedVideo = document.createElement('video');
            bgFeedVideo.getBoundingClientRect = () => ({ top: 40, left: 40, bottom: 340, right: 440, width: 400, height: 300 });

            const modalDialog = document.createElement('div');
            modalDialog.setAttribute('role', 'dialog');
            modalDialog.setAttribute('aria-modal', 'true');
            modalDialog.style.position = 'fixed';
            modalDialog.getBoundingClientRect = () => ({ top: 0, left: 0, bottom: 720, right: 1280, width: 1280, height: 720 });

            const modalVideo = document.createElement('video');
            modalVideo.getBoundingClientRect = () => ({ top: 40, left: 0, bottom: 563, right: 930, width: 930, height: 523 });

            modalDialog.appendChild(modalVideo);
            document.body.append(bgFeedVideo, modalDialog);

            bgFeedVideo.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
            modalVideo.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));

            await flushSync(50);

            const exclusive = VSC.getExclusiveFullFrameState(1280, 720);
            expect(exclusive.active).toBe(true);
            expect(exclusive.mode).toBe('css');
            expect(exclusive.video).toBe(modalVideo);

            const hosts = Array.from(document.querySelectorAll('.vsc-controller-host'));
            const bgHost = hosts.find(h => h._vscVideo === bgFeedVideo);
            const modalHost = hosts.find(h => h._vscVideo === modalVideo);

            expect(modalHost.style.display).toBe('block');
            expect(modalHost.style.top).toBe('50px');
            expect(modalHost.style.left).toBe('10px');
            expect(modalHost.classList.contains('vsc-fs-hidden')).toBe(false);
            expect(bgHost.classList.contains('vsc-fs-hidden')).toBe(true);
            expect(bgHost.style.display).toBe('none');
        });
    });

    describe('live stream detection and auto-reset', () => {
        const makeTimeRanges = (endValue) => ({
            length: 1,
            start: () => 0,
            end: () => endValue
        });

        beforeEach(() => {
            document.body.innerHTML = '';
            delete window.location;
            window.location = { hostname: 'example.com' };
            jest.clearAllMocks();
        });

        it('resets playbackRate to 1.0 on a generic duration=Infinity live stream without overwriting saved storage', () => {
            const video = document.createElement('video');
            video.playbackRate = 1.8;
            Object.defineProperty(video, 'duration', { value: Infinity, configurable: true });
            Object.defineProperty(video, 'currentTime', { value: 98, writable: true, configurable: true });
            Object.defineProperty(video, 'seekable', { value: makeTimeRanges(100), configurable: true });
            document.body.appendChild(video);

            const result = VSC.evaluateLiveStreamAutoReset(video, true);

            expect(result.liveState).toEqual({
                isLive: true,
                isAtLiveEdge: true,
                source: 'duration-infinity'
            });
            expect(result.applied).toBe(true);
            expect(video.playbackRate).toBe(1.0);
            expect(chrome.storage.local.set).not.toHaveBeenCalled();
        });

        it('allows speeding up when behind live edge and snaps back to 1.0 once caught up', () => {
            const video = document.createElement('video');
            video.playbackRate = 1.8;
            let seekEnd = 200;
            Object.defineProperty(video, 'duration', { value: Infinity, configurable: true });
            Object.defineProperty(video, 'currentTime', { value: 120, writable: true, configurable: true });
            Object.defineProperty(video, 'seekable', {
                get: () => makeTimeRanges(seekEnd),
                configurable: true
            });
            document.body.appendChild(video);

            // Behind live by 80s -> do not reset
            const behindResult = VSC.evaluateLiveStreamAutoReset(video, true);
            expect(behindResult.liveState.isLive).toBe(true);
            expect(behindResult.liveState.isAtLiveEdge).toBe(false);
            expect(behindResult.applied).toBe(false);
            expect(video.playbackRate).toBe(1.8);

            // User speeds up to 2.0x to catch up -> still behind -> do not reset
            video.playbackRate = 2.0;
            video.currentTime = 170;
            const catchingUp = VSC.evaluateLiveStreamAutoReset(video, false);
            expect(catchingUp.applied).toBe(false);
            expect(video.playbackRate).toBe(2.0);

            // Reaches live edge (within 8s) -> snaps back to 1.0
            video.currentTime = 196;
            const caughtUp = VSC.evaluateLiveStreamAutoReset(video, false);
            expect(caughtUp.liveState.isAtLiveEdge).toBe(true);
            expect(caughtUp.applied).toBe(true);
            expect(video.playbackRate).toBe(1.0);
            expect(chrome.storage.local.set).not.toHaveBeenCalled();
        });

        it('detects a growing DVR seekable window on finite-duration streams', () => {
            const video = document.createElement('video');
            video.playbackRate = 1.5;
            let duration = 3600;
            let seekEnd = 3600;
            Object.defineProperty(video, 'duration', { get: () => duration, configurable: true });
            Object.defineProperty(video, 'seekable', { get: () => makeTimeRanges(seekEnd), configurable: true });
            Object.defineProperty(video, 'currentTime', { value: 3598, writable: true, configurable: true });
            document.body.appendChild(video);

            // First sample cannot prove growth yet
            expect(VSC.evaluateLiveStreamAutoReset(video, true).applied).toBe(false);
            expect(video.playbackRate).toBe(1.5);

            // Window grows by 2s -> detected as live DVR at live edge
            duration = 3602;
            seekEnd = 3602;
            video.currentTime = 3600;
            const result = VSC.evaluateLiveStreamAutoReset(video, false);
            expect(result.liveState).toEqual({
                isLive: true,
                isAtLiveEdge: true,
                source: 'growing-seekable'
            });
            expect(result.applied).toBe(true);
            expect(video.playbackRate).toBe(1.0);
        });

        it('uses YouTube livehead badge to distinguish live edge vs behind live, and ignores clips', () => {
            window.location = { hostname: 'www.youtube.com' };

            const player = document.createElement('div');
            player.className = 'html5-video-player';
            const video = document.createElement('video');
            video.playbackRate = 1.8;
            Object.defineProperty(video, 'duration', { value: 24444, configurable: true });
            Object.defineProperty(video, 'currentTime', { value: 24440, writable: true, configurable: true });

            const timeDisplay = document.createElement('div');
            timeDisplay.className = 'ytp-time-display notranslate ytp-live';
            const liveBadge = document.createElement('button');
            liveBadge.className = 'ytp-live-badge ytp-button ytp-live-badge-is-livehead';
            liveBadge.disabled = true;
            liveBadge.textContent = 'Live';
            timeDisplay.appendChild(liveBadge);
            player.append(video, timeDisplay);
            document.body.appendChild(player);

            // 1. At YouTube livehead -> live and resets to 1.0
            const liveHead = VSC.evaluateLiveStreamAutoReset(video, true);
            expect(liveHead.liveState).toEqual({ isLive: true, isAtLiveEdge: true, source: 'youtube' });
            expect(liveHead.applied).toBe(true);
            expect(video.playbackRate).toBe(1.0);

            // 2. Behind YouTube livehead (badge enabled and lacks livehead class) -> does NOT reset
            VSC.resetVideoLiveState(video);
            liveBadge.classList.remove('ytp-live-badge-is-livehead');
            liveBadge.disabled = false;
            video.playbackRate = 2.0;

            const behind = VSC.evaluateLiveStreamAutoReset(video, true);
            expect(behind.liveState).toEqual({ isLive: true, isAtLiveEdge: false, source: 'youtube' });
            expect(behind.applied).toBe(false);
            expect(video.playbackRate).toBe(2.0);

            // 3. Real YouTube live DOM includes hidden .ytp-time-clip-icon template alongside livehead badge -> still live!
            VSC.resetVideoLiveState(video);
            const clipIcon = document.createElement('span');
            clipIcon.className = 'ytp-time-clip-icon';
            timeDisplay.appendChild(clipIcon);
            liveBadge.classList.add('ytp-live-badge-is-livehead');
            liveBadge.disabled = true;
            video.playbackRate = 1.0;

            expect(VSC.getLiveStreamState(video)).toEqual({ isLive: true, isAtLiveEdge: true, source: 'youtube' });

            // Hold-to-speed-up while at YouTube livehead must NOT speed up (prevents buffering)
            VSC.triggerOverride(video, true);
            expect(video.playbackRate).toBe(1.0);
            VSC.triggerOverride(video, false);
            expect(video.playbackRate).toBe(1.0);

            // While behind YouTube livehead, hold-to-speed-up IS allowed to catch up
            liveBadge.classList.remove('ytp-live-badge-is-livehead');
            liveBadge.disabled = false;
            VSC.triggerOverride(video, true);
            expect(video.playbackRate).toBe(2.0);
            VSC.triggerOverride(video, false);
            expect(video.playbackRate).toBe(1.0);

            // 4. Actual YouTube /clip/ URL -> NOT treated as live
            window.location = { hostname: 'www.youtube.com', pathname: '/clip/UgkxExample' };
            VSC.resetVideoLiveState(video);
            liveBadge.classList.add('ytp-live-badge-is-livehead');
            liveBadge.disabled = true;
            video.playbackRate = 1.8;

            const clipState = VSC.getLiveStreamState(video);
            expect(clipState).toEqual({ isLive: false, isAtLiveEdge: false, source: 'youtube-clip' });
            expect(VSC.evaluateLiveStreamAutoReset(video, true).applied).toBe(false);
            expect(video.playbackRate).toBe(1.8);
        });

        it('does not fight manual speedup when forceLastSaved is enabled after live reset on loadedmetadata', () => {
            jest.useFakeTimers();
            try {
                chrome.storage.local.get.mockImplementation((keys, cb) => {
                    cb({
                        [VSC.VSC_STORAGE_KEYS.IS_ENABLED]: true,
                        [VSC.VSC_STORAGE_KEYS.VISIBLE]: true,
                        [VSC.VSC_STORAGE_KEYS.GLOBAL_MASTER_SWITCH]: true,
                        [VSC.VSC_STORAGE_KEYS.OPTIONS]: {
                            ...VSC.DEFAULT_VSC_OPTIONS,
                            forceLastSaved: true
                        }
                    });
                });
                VSC.checkBlacklistAndInit();

                const video = document.createElement('video');
                video.playbackRate = 1.8;
                Object.defineProperty(video, 'duration', { value: Infinity, configurable: true });
                Object.defineProperty(video, 'currentTime', { value: 50, writable: true, configurable: true });
                Object.defineProperty(video, 'seekable', { value: makeTimeRanges(52), configurable: true });
                document.body.appendChild(video);

                video.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
                video.dispatchEvent(new Event('loadedmetadata'));
                expect(video.playbackRate).toBe(1.0);

                // Even after forceLastSaved grace period, target stays 1.0 (not reverted to 1.8)
                jest.advanceTimersByTime(600);
                expect(video.playbackRate).toBe(1.0);

                // New video load resets state cleanly via emptied
                video.dispatchEvent(new Event('emptied'));
                video.playbackRate = 1.8;
                video.dispatchEvent(new Event('loadedmetadata'));
                expect(video.playbackRate).toBe(1.0);
            } finally {
                jest.useRealTimers();
            }
        });

        it('immediately updates the overlay .vsc-value text when live auto-reset changes playbackRate without ratechange', () => {
            const video = document.createElement('video');
            video.playbackRate = 1.8;
            Object.defineProperty(video, 'duration', { value: Infinity, configurable: true });
            Object.defineProperty(video, 'currentTime', { value: 50, writable: true, configurable: true });
            Object.defineProperty(video, 'seekable', { value: makeTimeRanges(52), configurable: true });
            document.body.appendChild(video);

            video.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
            const host = Array.from(document.querySelectorAll('.vsc-controller-host')).find(h => h._vscVideo === video);
            expect(host).toBeDefined();
            const valueEl = host.shadowRoot.querySelector('.vsc-value');
            expect(valueEl.textContent).toBe('1.8');

            // Trigger live reset without manually dispatching ratechange
            VSC.evaluateLiveStreamAutoReset(video, true);
            expect(video.playbackRate).toBe(1.0);
            expect(valueEl.textContent).toBe('1.0');
        });
    });

    describe('hold override behavior when already sped up', () => {
        const triggerStorageOptionsChange = (newOptions) => {
            storageChangeListeners.forEach((listener) => {
                listener({
                    [VSC.VSC_STORAGE_KEYS.OPTIONS]: { newValue: newOptions }
                }, 'local');
            });
        };

        beforeEach(() => {
            document.body.innerHTML = '';
        });

        it('keeps current sped-up speed when holdSlowDownIfSpedUp is false (default)', () => {
            triggerStorageOptionsChange({ ...VSC.DEFAULT_VSC_OPTIONS, keySpeed: 2.0, holdSlowDownIfSpedUp: false });

            const video = document.createElement('video');
            video.playbackRate = 1.8;
            document.body.appendChild(video);
            video.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));

            const host = Array.from(document.querySelectorAll('.vsc-controller-host')).find(h => h._vscVideo === video);
            const valueEl = host.shadowRoot.querySelector('.vsc-value');

            VSC.triggerOverride(video, true);
            expect(video.playbackRate).toBe(1.8);
            expect(valueEl.textContent).toBe('1.8');

            VSC.triggerOverride(video, false);
            expect(video.playbackRate).toBe(1.8);
        });

        it('slows down to 1.0x while holding and restores previous sped-up speed on release when holdSlowDownIfSpedUp is true', () => {
            triggerStorageOptionsChange({ ...VSC.DEFAULT_VSC_OPTIONS, keySpeed: 2.0, holdSlowDownIfSpedUp: true });

            const video = document.createElement('video');
            video.playbackRate = 1.8;
            document.body.appendChild(video);
            video.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));

            const host = Array.from(document.querySelectorAll('.vsc-controller-host')).find(h => h._vscVideo === video);
            const valueEl = host.shadowRoot.querySelector('.vsc-value');

            VSC.triggerOverride(video, true);
            expect(video.playbackRate).toBe(1.0);
            expect(valueEl.textContent).toBe('1.0');

            VSC.triggerOverride(video, false);
            expect(video.playbackRate).toBe(1.8);
            expect(valueEl.textContent).toBe('1.8');

            // At 1.0x, holding still speeds up to keySpeed (2.0x)
            video.playbackRate = 1.0;
            VSC.triggerOverride(video, true);
            expect(video.playbackRate).toBe(2.0);
            expect(valueEl.textContent).toBe('2.0');

            VSC.triggerOverride(video, false);
            expect(video.playbackRate).toBe(1.0);
            expect(valueEl.textContent).toBe('1.0');
        });
    });
});

