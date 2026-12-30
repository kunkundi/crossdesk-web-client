(function () {
  const ControlType = {
    mouse: 0,
    keyboard: 1,
    audio_capture: 2,
    host_infomation: 3,
    display_id: 4,
  };

  const MouseFlag = {
    move: 0,
    left_down: 1,
    left_up: 2,
    right_down: 3,
    right_up: 4,
    middle_down: 5,
    middle_up: 6,
    wheel_vertical: 7,
    wheel_horizontal: 8,
  };

  const CursorRenderMode = { hidden: 3, unknown: 4 };
  const CursorHiddenReason = { systemSuppressed: 2, noPointingDevice: 3 };
  const TAP_MAX_DURATION = 300;
  const TAP_MOVE_TOLERANCE = 10;
  const WHEEL_STEP = 10;
  const MIDDLE_HOLD_MS = 350;
  const DOUBLE_TAP_RADIUS = 12;
  const PINCH_SPAN_TOLERANCE = 6;
  const MOUSE_MODE_STORAGE_KEY = "crossdesk.mouseMode";

  // Use physical positions for rules. Unmapped keys keep the browser's layout.
  const keyboardCodes = new Map([
    ["CapsLock", 20], ["ControlLeft", 162], ["ControlRight", 163], ["AltLeft", 164],
    ["AltRight", 165], ["ShiftLeft", 160], ["ShiftRight", 161], ["MetaLeft", 91], ["MetaRight", 92],
    ["Escape", 27], ["Tab", 9], ["Enter", 13], ["Space", 32], ["Backspace", 8], ["Delete", 46],
    ["Insert", 45], ["Home", 36], ["End", 35], ["PageUp", 33], ["PageDown", 34],
    ["ArrowLeft", 37], ["ArrowUp", 38], ["ArrowRight", 39], ["ArrowDown", 40],
    ["PrintScreen", 44], ["Pause", 19], ["ScrollLock", 145], ["NumLock", 144],
  ]);
  for (let i = 1; i <= 12; ++i) keyboardCodes.set("F" + i, 111 + i);
  for (let i = 65; i <= 90; ++i) keyboardCodes.set("Key" + String.fromCharCode(i), i);
  for (let i = 0; i < 10; ++i) keyboardCodes.set("Digit" + i, 48 + i);
  for (let i = 0; i < 10; ++i) keyboardCodes.set("Numpad" + i, 96 + i);
  for (const [code, vk] of Object.entries({
    Semicolon: 186, Equal: 187, Comma: 188, Minus: 189, Period: 190, Slash: 191, Backquote: 192,
    BracketLeft: 219, Backslash: 220, BracketRight: 221, Quote: 222, NumpadMultiply: 106,
    NumpadAdd: 107, NumpadSubtract: 109, NumpadDecimal: 110, NumpadDivide: 111,
  })) keyboardCodes.set(code, vk);

  function physicalKey(event) {
    const vk = event.keyCode || event.which;
    if (keyboardCodes.has(event.code)) return keyboardCodes.get(event.code);
    if (vk >= 16 && vk <= 18) return 160 + (vk - 16) * 2 + (event.location === 2 ? 1 : 0);
    if (vk === 91 || vk === 224) return event.location === 2 ? 92 : 91;
    return vk;
  }

  function loadMouseMode() {
    try {
      if (window.localStorage.getItem(MOUSE_MODE_STORAGE_KEY) === "absolute") return "absolute";
    } catch (_) { /* Storage may be disabled. */ }
    return "relative";
  }

  const POINTER_INSET = 18;
  const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
  const clamp01 = value => clamp(value, 0, 1);
  const containsPoint = (rect, x, y) => rect &&
    x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  const edgePan = (point, low, high) => {
    const inset = Math.min(POINTER_INSET, (high - low) / 2);
    return clamp(point, low + inset, high - inset) - point;
  };
  const isTextInput = (el) => {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === "textarea") return true;
    if (tag !== "input") return false;
    const type = (el.getAttribute("type") || "text").toLowerCase();
    return !["checkbox", "radio", "button", "submit", "reset"].includes(type);
  };

  const LOCAL_CONTROLS = "#file-manager, #connected-panel, #panel-collapsed-bar, #session-menu-shield, #virtual-mouse, #virtual-keyboard, .locked-select-menu";

  // Pointer Lock targets the video even when the page cursor is over local UI.
  // Route only status-panel gestures here, keeping their press/release ownership
  // separate from remote mouse buttons.
  class LockedPanelController {
    constructor(control) {
      this.control = control;
      this.press = null;
      this.hover = null;
      this.inside = false;
      this.menu = null;
      for (const type of ["mousedown", "mousemove", "mouseup", "click",
        "dblclick", "auxclick", "contextmenu"]) {
        document.addEventListener(type, (event) => {
          if (control.state.pointerLocked && event.target === control.elements.video) {
            event.preventDefault();
            event.stopImmediatePropagation();
          }
        }, { capture: true });
      }
    }

    target() {
      const pos = this.control.state.lockedPointerPos;
      if (!pos) return null;
      const hit = document.elementFromPoint?.(pos.x, pos.y);
      if (!hit?.closest(LOCAL_CONTROLS)) return null;
      const target = hit.closest("button, select, input, a, #panel-collapsed-bar, #keyboard-header");
      return target || hit;
    }

    emit(type, target, event = {}, cancelled = false) {
      const pos = this.control.state.lockedPointerPos || { x: 0, y: 0 };
      const mouse = new MouseEvent(type, {
        bubbles: !["mouseenter", "mouseleave"].includes(type),
        cancelable: true,
        clientX: pos.x, clientY: pos.y,
        detail: type === "click" ? 1 : 0,
        button: event.button ?? 0, buttons: event.buttons ?? 0,
        ctrlKey: event.ctrlKey, shiftKey: event.shiftKey,
        altKey: event.altKey, metaKey: event.metaKey,
      });
      if (cancelled) mouse.crossdeskPointerCancelled = true;
      target.dispatchEvent(mouse);
    }

    setHover(target) {
      const inside = !!(target || this.menu || this.press);
      if (this.hover === target && this.inside === inside) return;
      if (this.hover !== target) {
        this.hover?.classList.remove("pointer-lock-hover");
        target?.classList.add("pointer-lock-hover");
        this.hover = target;
      }
      const panel = document.getElementById("connected-panel");
      panel?.classList.toggle("pointer-lock-within", inside);
      if (inside !== this.inside) {
        this.inside = inside;
        if (panel) this.emit(inside ? "mouseenter" : "mouseleave", panel);
        if (!inside && this.control.state.pointerLocked) {
          this.control.elements.video?.focus({ preventScroll: true });
        }
      }
    }

    down(event) {
      if (this.control.pressedMouseButtons.size) return false;
      if (this.press) return true;
      const target = this.target();
      if (this.menu && !this.menu.element.contains(target)) {
        this.closeMenu();
        event.preventDefault();
        return true;
      }
      if (!target) return false;
      event.preventDefault();
      if (event.button !== 0 || target.matches(":disabled")) return true;
      this.control.releaseKeyboardKeys();
      this.press = { target, ...this.control.state.lockedPointerPos, dragged: false };
      target.classList.add("pointer-lock-active");
      target.focus?.({ preventScroll: true });
      this.emit("mousedown", target, event);
      return true;
    }

    move(event) {
      if (this.control.pressedMouseButtons.size) {
        this.setHover(null);
        return false;
      }
      const target = this.target();
      this.setHover(target);
      if (this.press) {
        const pos = this.control.state.lockedPointerPos;
        this.press.dragged ||= Math.abs(pos.x - this.press.x) > 5 ||
          Math.abs(pos.y - this.press.y) > 5;
      }
      const recipient = this.press?.target || target;
      if (recipient) this.emit("mousemove", recipient, event);
      return !!(recipient || this.menu);
    }

    up(event) {
      if (!this.press) return false;
      // The browser can clear the lock before pointerlockchange is delivered.
      if (document.pointerLockElement !== this.control.elements.video) {
        this.reset();
        return true;
      }
      if (event.button !== 0) return true;
      event.preventDefault();
      const press = this.press;
      const target = this.target();
      this.press = null;
      press.target.classList.remove("pointer-lock-active");
      this.emit("mouseup", press.target, event);
      if (!press.dragged && press.target === target && target.isConnected) {
        if (target.tagName === "SELECT") this.openMenu(target);
        else this.emit("click", target, event);
      }
      this.setHover(this.control.state.pointerLocked ? this.target() : null);
      return true;
    }

    wheel(event) {
      const target = this.target();
      if (!target && !this.menu && !this.press) return false;
      event.preventDefault();
      if (this.menu && this.menu.element.contains(target)) {
        const scale = event.deltaMode === 1 ? 16 :
          event.deltaMode === 2 ? this.menu.element.clientHeight : 1;
        this.menu.element.scrollTop += event.deltaY * scale;
      } else if (target === this.control.elements.virtualWheel && event.deltaY) {
        this.control.stepVirtualWheel(Math.sign(event.deltaY));
      } else {
        const scroll = target?.closest(".session-menu-body, .keyboard-layout");
        if (scroll) scroll.scrollTop += event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroll.clientHeight : 1);
      }
      return true;
    }

    openMenu(select) {
      this.closeMenu();
      if (select.disabled) return;
      const menu = document.createElement("div");
      menu.className = "locked-select-menu";
      menu.setAttribute("role", "listbox");
      menu.setAttribute("aria-label", select.labels?.[0]?.textContent || "选择");
      const buttons = [];
      for (const [index, option] of Array.from(select.options).entries()) {
        if (option.hidden) continue;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "locked-select-option";
        button.textContent = option.label;
        button.disabled = option.disabled || !!option.parentElement.disabled;
        button.setAttribute("role", "option");
        button.setAttribute("aria-selected", String(option.selected));
        button.addEventListener("click", () => {
          const changed = select.selectedIndex !== index;
          select.selectedIndex = index;
          this.closeMenu();
          if (changed) {
            select.dispatchEvent(new Event("input", { bubbles: true }));
            select.dispatchEvent(new Event("change", { bubbles: true }));
          }
        });
        menu.appendChild(button);
        if (!button.disabled) buttons.push(button);
      }
      menu.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          this.closeMenu();
        } else if (["ArrowDown", "ArrowUp", "Home", "End", "Tab"].includes(event.key)) {
          const step = event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey) ? -1 : 1;
          const current = buttons.indexOf(document.activeElement);
          const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 :
            (current + step + buttons.length) % buttons.length;
          buttons[next]?.focus();
          buttons[next]?.scrollIntoView({ block: "nearest" });
        } else return;
        event.preventDefault();
      });
      document.body.appendChild(menu);
      this.menu = { element: menu, select };
      const rect = select.getBoundingClientRect();
      menu.style.minWidth = `${Math.min(Math.max(160, rect.width), window.innerWidth - 16)}px`;
      const bounds = menu.getBoundingClientRect();
      menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - bounds.width - 8))}px`;
      menu.style.top = `${Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - bounds.height - 8))}px`;
      const selected = buttons.find(button => button.getAttribute("aria-selected") === "true") || buttons[0];
      selected?.focus({ preventScroll: true });
      selected?.scrollIntoView({ block: "nearest" });
      this.setHover(select);
    }

    closeMenu() {
      if (!this.menu) return;
      this.menu.element.remove();
      this.menu = null;
      this.control.elements.video?.focus({ preventScroll: true });
    }

    reset() {
      if (this.press) {
        const target = this.press.target;
        this.press = null;
        target.classList.remove("pointer-lock-active");
        this.emit("mouseup", target, {}, true);
      }
      this.closeMenu();
      this.setHover(null);
    }
  }

  class VirtualMousePanel {
    constructor(control) {
      this.control = control;
      this.panel = document.getElementById("virtual-mouse");
      this.locator = document.getElementById("cursor-locator");
      this.hostPointerMissing = false;
      this.bounds = null;
      this.fixedPointer = false;
      this.hotspot = null;
      this.manualPosition = null;
    }

    layout(bounds = this.bounds) {
      this.bounds = bounds;
      this.hotspot = null;
      if (bounds) this.place(bounds);

      const { videoRect: rect, normalizedPos: point } = this.control.state;
      if (!this.locator) return;
      const fallback = this.hostPointerMissing && rect?.width && !this.control.viewOnly &&
        this.control.isChannelOpen() && Number.isFinite(this.control.lastMouseInputAt);
      this.locator.hidden = !this.hotspot && !fallback;
      if (!this.locator.hidden) {
        const tip = this.hotspot || { x: rect.left + point.x * rect.width, y: rect.top + point.y * rect.height };
        this.locator.style.transform = `translate(${tip.x}px, ${tip.y}px)`;
      }
    }

    place(bounds) {
      const width = this.panel.offsetWidth, height = this.panel.offsetHeight;
      const right = Math.max(bounds.left, bounds.right - width);
      const bottom = Math.max(bounds.top, bounds.bottom - height);
      let left = this.manualPosition?.x ?? right, top = this.manualPosition?.y ?? bottom;
      const lift = 24, inset = 16;
      if (this.fixedPointer) {
        // Place against the centered, fitted desktop, independently of its pan and zoom.
        const { video, videoContainer } = this.control.elements;
        const fit = this.control.getRenderedVideoContentRect(video, videoContainer.getBoundingClientRect());
        left = fit.right - Math.min(inset, fit.width / 2) - inset;
        top = Math.min(bounds.top + (bounds.bottom - bounds.top) * 0.8 - height,
          fit.bottom - Math.min(lift, fit.height / 2) + lift);
      }
      left = clamp(left, bounds.left, right);
      top = clamp(top, bounds.top, bottom);
      const headroom = this.fixedPointer ? lift : 0;
      const kb = this.control.elements.virtualKeyboard?.getBoundingClientRect();
      if (kb?.height && left < kb.right && left + width > kb.left && top - headroom < kb.bottom && top + height > kb.top) {
        const above = kb.top - height - 6;
        top = above >= bounds.top + headroom || kb.bottom + headroom + 6 > bottom
          ? clamp(above, bounds.top, bottom) : kb.bottom + headroom + 6;
      }
      this.panel.style.left = left + "px";
      this.panel.style.top = top + "px";
      if (this.fixedPointer) this.hotspot = { x: left + inset, y: Math.max(bounds.top, top - lift) };
    }

    moveGripBy(dx, dy) {
      if (this.fixedPointer || !this.bounds) return;
      const rect = this.panel.getBoundingClientRect();
      this.manualPosition = { x: rect.left + dx, y: rect.top + dy };
      this.layout();
    }

    panDesktop(dx, dy) {
      const rect = this.control.state.videoRect, tip = this.hotspot;
      if (!tip || !rect?.width || !rect.height) return;
      dx = clamp(dx, Math.min(0, tip.x - rect.right), Math.max(0, tip.x - rect.left));
      dy = clamp(dy, Math.min(0, tip.y - rect.bottom), Math.max(0, tip.y - rect.top));
      if (!dx && !dy) return;
      const state = this.control.state;
      state.freelyPanned = true;
      this.control.setViewport(state.currentScale, state.currentTranslateX + dx, state.currentTranslateY + dy);
    }

    moveBy(dx, dy) {
      if (!this.bounds || (!dx && !dy)) return;
      this.control.ensureVideoRect();
      if (this.hotspot) this.panDesktop(-dx, -dy);
      else this.control.moveRelativePointer(dx, dy);
      this.control.sendTouchMouseAction(MouseFlag.move);
    }
  }

  class ControlManager {
    constructor() {
      this.dataChannel = null;
      this.viewOnly = false;
      this.invertWheel = false;
      this.autoKeyboard = false;
      this.supportsTextFocus = false;
      this.focusSequence = 0;
      this.focusPress = null;
      this.pendingFocus = null;
      this.motionChannel = null;
      this.inputProtocol = false;
      this.inputEpoch = 0;
      this.inputSequence = 0;
      this.pendingMotion = null;
      this.motionTimer = null;
      this.lastMotionAt = 0;
      this.elements = {
        video: document.getElementById("video"),
        mediaContainer: document.getElementById("media"),
        videoContainer: document.getElementById("video-container"),
        virtualLeftBtn: document.getElementById("virtual-left-btn"),
        virtualRightBtn: document.getElementById("virtual-right-btn"),
        virtualWheel: document.getElementById("virtual-wheel"),
        virtualKeyboard: document.getElementById("virtual-keyboard"),
        keyboardClose: document.getElementById("keyboard-close"),
      };

      this.pressedMouseButtons = new Set();
      this.pressedKeyboardKeys = new Set();
      this.keyboardCodes = keyboardCodes;
      this.keyReplacements = new Map();
      this.physicalPresses = new Map();
      this.lockedCursor = null;

      this.virtualKeyTimers = new Map(); // Store timers for each key element
      this.virtualPresses = new Map();
      this.fixedPointerDrag = null;
      this.wheelPhase = 2;

      this.state = {
        pointerLocked: false,
        pointerLockFailed: false,
        lockedPointerPos: null,
        normalizedPos: { x: 0.5, y: 0.5 },
        lastPointerPos: null,
        lastWheelAt: 0,
        draggingPanel: false, // Track if status panel is being dragged
        pointerLockToastTimer: null,
        videoRect: null,
        isMobile: false,
        mobileControlMode: loadMouseMode(),
        touchGesture: null,
        touchLastPos: null,
        desktopPointerCalibrated: false,
        // Pinch zoom state
        pinchZoomActive: false,
        initialPinchDistance: 0,
        initialScale: 1.0,
        currentScale: 1.0,
        edgePanned: false,
        freelyPanned: false,
        lastTap: null,
        // Pan state (for dragging zoomed image)
        initialPinchCenter: null,
        initialTranslateX: 0,
        initialTranslateY: 0,
        currentTranslateX: 0,
        currentTranslateY: 0,
      };

      this.virtualMouse = new VirtualMousePanel(this);
      this.lockedPanel = new LockedPanelController(this);

      this.onPointerLockChange = this.onPointerLockChange.bind(this);
      this.onPointerLockError = this.onPointerLockError.bind(this);
      this.onPointerDown = this.onPointerDown.bind(this);
      this.onPointerMove = this.onPointerMove.bind(this);
      this.onPointerUp = this.onPointerUp.bind(this);
      this.onPointerCancel = this.onPointerCancel.bind(this);
      this.onWheel = this.onWheel.bind(this);

      this.onTouchStart = this.onTouchStart.bind(this);
      this.onTouchMove = this.onTouchMove.bind(this);
      this.onTouchEnd = this.onTouchEnd.bind(this);

      this.init();
    }

    init() {
      const { video } = this.elements;
      if (!video) {
        console.warn("CrossDeskControl: video element not found");
        return;
      }

      video.style.pointerEvents = "auto";
      video.tabIndex = 0;

      video.addEventListener("resize", () => {
        this.state.lastTap = null;
        this.ensureVideoRect();
        this.constrainViewport();
        this.virtualMouse.layout();
      });
      this.bindPointerLockEvents();
      this.bindPointerListeners();
      this.bindKeyboardListeners();
      this.setupVirtualMouse();
      this.setupVirtualKeyboard();
    }

    setViewOnly(enabled) {
      if (this.viewOnly === enabled) return;
      this.cancelLocalInput();
      this.hideVirtualKeyboard();
      this.viewOnly = enabled;
      this.elements.video.style.cursor = "";
      this.state.desktopPointerCalibrated = false;
      this.state.lastPointerPos = null;
      if (enabled && document.pointerLockElement === this.elements.video) document.exitPointerLock?.();
    }

    setDataChannel(channel) {
      if (channel !== this.dataChannel) {
        this.cancelLocalInput();
        this.resetZoom();
        this.state.normalizedPos = { x: 0.5, y: 0.5 };
        this.displayId = 0;
        this.supportsTextFocus = false;
        this.cursorSequence = null;
        this.lastMouseInputAt = -Infinity;
        this.virtualMouse.hostPointerMissing = false;
        this.virtualMouse.layout();
        this.elements.video.style.cursor = "";
        this.lockedPanel.reset();
        if (!channel && this.state.pointerLocked) {
          document.exitPointerLock?.();
          this.resetLockedPointer();
        }
        this.state.pointerLockFailed = false;
        this.state.lastPointerPos = null;
        this.state.desktopPointerCalibrated = false;
        this.clearPendingMotion();
        this.motionChannel = null;
        this.inputProtocol = false;
        this.inputEpoch = 0;
        this.inputSequence = 0;
      }
      this.dataChannel = channel;
    }

    trackTextFocus(action) {
      if (!this.state.isMobile || !this.autoKeyboard || !this.supportsTextFocus ||
          this.elements.virtualKeyboard?.style.display !== "none") return;
      const { x, y, flag } = action.mouse;
      if (flag !== MouseFlag.move) this.pendingFocus = null;
      if (flag === MouseFlag.left_down) {
        this.focusPress = { x, y, at: performance.now() };
        return;
      }
      const press = this.focusPress;
      if (!press) return;
      if (Math.abs(x - press.x) > .012 || Math.abs(y - press.y) > .012 ||
          performance.now() - press.at >= 500) {
        this.focusPress = null;
        return;
      }
      if (flag === MouseFlag.move) return;
      this.focusPress = null;
      if (flag !== MouseFlag.left_up) return;
      this.focusSequence = this.focusSequence % 0x7fffffff + 1;
      this.pendingFocus = { id: this.focusSequence, expires: performance.now() + 2300 };
      action.focus_request = this.focusSequence;
    }

    receiveTextFocus(focus) {
      const pending = this.pendingFocus;
      if (!pending || focus?.request_id !== pending.id) return;
      this.pendingFocus = null;
      if (!this.state.isMobile || !this.autoKeyboard || !this.supportsTextFocus ||
          this.viewOnly || document.hidden || !this.isChannelOpen() ||
          focus.display_id !== this.displayId || performance.now() > pending.expires) return;
      if (focus.state === "editable" && this.elements.virtualKeyboard?.style.display === "none")
        this.showVirtualKeyboard();
    }

    receiveCursorState(state) {
      if (!Number.isInteger(state?.seq) || state.seq < 0 || state.seq > 0xffffffff ||
          (this.cursorSequence !== null && ((state.seq - this.cursorSequence) | 0) <= 0)) return;
      this.cursorSequence = state.seq;
      // Web streams include the cursor even when the native stream uses a
      // separate cursor. Only replace an explicitly suppressed or absent pointer.
      if ((state.display_id === this.displayId || state.display_id === -1) && state.render_mode !== CursorRenderMode.unknown) {
        const missing = state.render_mode === CursorRenderMode.hidden &&
          (state.hidden_reason === CursorHiddenReason.systemSuppressed || state.hidden_reason === CursorHiddenReason.noPointingDevice);
        if (this.virtualMouse.hostPointerMissing !== missing) {
          this.virtualMouse.hostPointerMissing = missing;
          this.virtualMouse.layout();
        }
      }
      // The host also sends shape-only heartbeats. In-flight samples must not
      // pull an active local drag (or its following click) back to an older pixel.
      if (state.position_update === false || state.position_valid !== true || state.display_id !== this.displayId ||
          !Number.isFinite(state.x) || !Number.isFinite(state.y) || state.x < 0 || state.x > 1 || state.y < 0 || state.y > 1 ||
          Date.now() - this.lastMouseInputAt < 300 || this.state.touchGesture || this.pressedMouseButtons.size ||
          this.virtualPresses.size || this.isDraggingAnyElement()) return;
      if (this.state.normalizedPos.x === state.x && this.state.normalizedPos.y === state.y) return;
      this.state.normalizedPos = { x: state.x, y: state.y };
      const pos = this.state.lockedPointerPos, rect = this.state.videoRect;
      if (this.state.pointerLocked && !this.state.edgePanned && !this.lockedPanel.press && pos && this.isInsideVideo(pos.x, pos.y) &&
          !this.isInsidePanel(pos.x, pos.y)) {
        this.state.lockedPointerPos = { x: rect.left + state.x * rect.width, y: rect.top + state.y * rect.height };
        this.updateLockedPointer(0, 0);
      }
      if (!this.virtualMouse.hotspot && this.virtualMouse.hostPointerMissing) this.virtualMouse.layout();
    }

    setMotionChannel(channel) {
      this.clearPendingMotion();
      this.motionChannel = channel;
      // Keep epochs on the reliable channel if motion temporarily closes.
      if (channel) this.inputProtocol = true;
    }

    clearPendingMotion() {
      if (this.motionTimer !== null) clearTimeout(this.motionTimer);
      this.motionTimer = null;
      this.pendingMotion = null;
    }

    sendMotion(action) {
      if (this.viewOnly) return;
      this.pendingMotion = this.stampDisplay ? this.stampDisplay(action) : action;
      if (!this.pendingMotion) return;
      if (this.motionTimer !== null) return;
      const flush = () => {
        this.motionTimer = null;
        const channel = this.motionChannel;
        if (!this.pendingMotion || channel?.readyState !== "open") return;
        if (channel.bufferedAmount > 512) {
          this.motionTimer = setTimeout(flush, 16);
          return;
        }
        const latest = this.pendingMotion;
        this.pendingMotion = null;
        try {
          channel.send(JSON.stringify({ ...latest,
            _input_epoch: this.inputEpoch, _input_seq: ++this.inputSequence }));
          this.lastMotionAt = Date.now();
        } catch (err) {
          // The next position supersedes a failed datagram; never queue old moves.
        }
      };
      const wait = Math.max(0, 16 - (Date.now() - this.lastMotionAt));
      if (wait) this.motionTimer = setTimeout(flush, wait);
      else flush();
    }

    isChannelOpen() {
      return this.dataChannel && this.dataChannel.readyState === "open";
    }

    send(action) {
      if (!this.isChannelOpen() || (this.viewOnly &&
          (action.type === ControlType.mouse || action.type === ControlType.keyboard))) return false;
      try {
        if (this.stampDisplay) action = this.stampDisplay(action);
        if (!action) return false;
        // Button/key/display actions form barriers across the reliable and
        // motion streams. Their coordinates supersede pending older motion.
        if (this.inputProtocol) {
          this.clearPendingMotion();
          action = { ...action, _input_epoch: ++this.inputEpoch,
            _input_seq: ++this.inputSequence };
        }
        const payload = JSON.stringify(action);
        this.dataChannel.send(payload);
        return true;
      } catch (err) {
        console.error("CrossDeskControl: failed to send action", err);
        return false;
      }
    }

    sendTouchMouseAction(flag, scroll = 0) {
      const tip = this.virtualMouse.hotspot;
      if (tip) {
        this.ensureVideoRect();
        this.updateNormalizedFromClient(tip.x, tip.y);
      }
      this.sendMouseAction({ ...this.state.normalizedPos, flag, scroll });
    }

    sendMouseAction({ x, y, flag, scroll = 0 }) {
      if (this.viewOnly || this.isDraggingAnyElement() || !Number.isFinite(x) || !Number.isFinite(y)) {
        return;
      }

      this.lastMouseInputAt = Date.now();
      this.state.normalizedPos = { x: clamp01(x), y: clamp01(y) };
      if (!this.virtualMouse.hotspot && this.virtualMouse.hostPointerMissing) this.virtualMouse.layout();
      const numericFlag =
        typeof flag === "string"
          ? (MouseFlag[flag] ?? MouseFlag.move)
          : flag | 0;

      const action = {
        type: ControlType.mouse,
        mouse: {
          ...this.state.normalizedPos,
          s: (numericFlag === MouseFlag.wheel_vertical && this.invertWheel ? -scroll : scroll) | 0,
          flag: numericFlag,
        },
      };

      this.trackTextFocus(action);
      if (numericFlag === MouseFlag.move && this.motionChannel?.readyState === "open") {
        this.sendMotion(action);
      } else if (numericFlag !== MouseFlag.move ||
                 !(this.dataChannel?.bufferedAmount > 16384)) {
        this.send(action);
      }
    }

    sendKeyboardAction(keyValue, isDown) {
      const action = {
        type: ControlType.keyboard,
        keyboard: {
          key_value: keyValue | 0,
          flag: isDown ? 0 : 1,
        },
      };
      this.send(action);
    }

    sendAudioCapture(enabled) {
      const action = {
        type: ControlType.audio_capture,
        audio_capture: !!enabled,
      };
      this.send(action);
    }

    sendDisplayId(id) {
      // 确保 id 是有效数字
      const numericId =
        typeof id === "number" && Number.isFinite(id) ? id : parseInt(id, 10);
      if (isNaN(numericId) || !Number.isFinite(numericId)) {
        console.warn("sendDisplayId: Invalid display_id:", id);
        return;
      }
      this.cancelLocalInput();
      this.resetZoom();
      this.displayId = numericId;
      this.virtualMouse.hostPointerMissing = false;
      this.virtualMouse.layout();
      const action = {
        type: ControlType.display_id,
        display_id: numericId | 0,
      };
      return this.send(action);
    }

    sendRawMessage(raw) {
      if (this.viewOnly || !this.isChannelOpen()) return false;
      try {
        this.dataChannel.send(raw);
        return true;
      } catch (err) {
        console.error("CrossDeskControl: failed to send raw message", err);
        return false;
      }
    }

    bindPointerLockEvents() {
      document.addEventListener("pointerlockchange", this.onPointerLockChange);
      document.addEventListener("pointerlockerror", this.onPointerLockError);
      window.addEventListener?.("resize", () => {
        this.lockedPanel.closeMenu();
        if (this.state.pointerLocked) this.updateLockedPointer(0, 0);
      });
      window.addEventListener?.("blur", () => {
        this.releaseMouseButtons();
        this.releaseKeyboardKeys();
        this.lockedPanel.reset();
      });
      document.addEventListener("keydown", (event) => {
        if (event.ctrlKey && event.key === "Escape") {
          document.exitPointerLock?.();
        }
      });
    }

    onPointerLockChange() {
      this.state.pointerLocked =
        document.pointerLockElement === this.elements.video;
      if (this.viewOnly && this.state.pointerLocked) { document.exitPointerLock?.(); return; }
      if (this.state.pointerLocked) {
        this.state.pointerLockFailed = false;
        this.ensureVideoRect();
        this.updateLockedPointer(0, 0);
      } else {
        this.releaseMouseButtons();
        this.releaseKeyboardKeys();
        this.resetLockedPointer();
        this.state.videoRect = null;
        if (!this.viewOnly && !this.virtualMouse.hotspot && this.state.mobileControlMode === "relative") this.showPointerLockToast(
          "已退出鼠标锁定，点击远程画面重新锁定",
          3000,
        );
      }
    }

    resetLockedPointer() {
      this.lockedPanel.reset();
      this.state.pointerLocked = false;
      this.state.lockedPointerPos = null;
      this.elements.video.style.cursor = "";
      if (this.lockedCursor) this.lockedCursor.style.display = "none";
    }

    getPointerPosition(event) {
      return this.state.pointerLocked && this.state.lockedPointerPos
        ? this.state.lockedPointerPos
        : { x: event.clientX, y: event.clientY };
    }

    updateLockedPointer(dx, dy) {
      this.ensureVideoRect();
      const rect = this.state.videoRect;
      if (!rect) return;
      const previous = this.state.lockedPointerPos || {
        x: rect.left + this.state.normalizedPos.x * rect.width,
        y: rect.top + this.state.normalizedPos.y * rect.height,
      };
      // Keep a viewport position independent of the remote desktop's bounds.
      // Pointer Lock's clientX/clientY remain frozen at the initial click.
      const pos = {
        x: Math.max(0, Math.min(
          window.innerWidth - 1,
          previous.x + (Number.isFinite(dx) ? dx : 0),
        )),
        y: Math.max(0, Math.min(
          window.innerHeight - 1,
          previous.y + (Number.isFinite(dy) ? dy : 0),
        )),
      };
      this.state.lockedPointerPos = pos;
      const showCursor = !!this.lockedPanel.press || !!this.lockedPanel.target() ||
        !this.isInsideVideo(pos.x, pos.y) || this.isInsidePanel(pos.x, pos.y);
      if (showCursor && !this.lockedCursor) {
        this.lockedCursor = document.createElement("div");
        this.lockedCursor.className = "locked-pointer-cursor";
        this.lockedCursor.setAttribute("aria-hidden", "true");
        document.body.appendChild(this.lockedCursor);
      }
      if (this.lockedCursor) {
        this.lockedCursor.style.display = showCursor ? "block" : "none";
        this.lockedCursor.style.transform = `translate(${pos.x}px, ${pos.y}px)`;
      }
    }

    sendPhysicalButton(button, down) {
      // A physical and a virtual press can own the same remote button.
      for (const press of this.virtualPresses.values()) {
        if (press.key === button && press.down) return;
      }
      this.sendTouchMouseAction(this.buttonToFlag(button, down));
    }

    releaseMouseButtons() {
      for (const button of this.pressedMouseButtons) this.sendPhysicalButton(button, false);
      this.pressedMouseButtons.clear();
      this.state.lastPointerPos = null;
    }

    releaseKeyboardKeys() {
      this.physicalPresses.clear();
      for (const key of [...this.pressedKeyboardKeys].reverse()) this.sendKeyboardAction(key, false);
      this.pressedKeyboardKeys.clear();
    }

    isLocalKeyboardTarget(target) {
      return isTextInput(target) ||
        !!target?.closest?.(LOCAL_CONTROLS) ||
        document.getElementById("panel-collapsed-bar")?.getAttribute?.("aria-expanded") === "true" ||
        (this.state.pointerLocked && !!(this.lockedPanel.press ||
          this.lockedPanel.menu || this.lockedPanel.target()));
    }

    onPointerLockError() {
      if (this.state.pointerLocked || !this.isChannelOpen()) return;
      if (!this.state.pointerLockFailed) {
        this.showPointerLockToast("鼠标锁定未成功，已切换普通鼠标控制", 2500);
      }
      this.state.pointerLockFailed = true;
    }

    bindPointerListeners() {
      const { video } = this.elements;
      if (!video) return;

      try {
        video.style.touchAction = "none";
      } catch (err) {}

      // A panned video can uncover the container. Both surfaces accept input,
      // while overlay controls keep ownership of events that start on them.
      const container = this.elements.videoContainer;
      for (const [type, handler] of [["pointerdown", this.onPointerDown], ["wheel", this.onWheel],
        ["touchstart", this.onTouchStart]]) {
        video.addEventListener(type, handler, { passive: false });
        container?.addEventListener(type, event => {
          if (event.target === container) handler(event);
        }, { passive: false });
      }
      document.addEventListener("pointermove", this.onPointerMove, {
        passive: false,
      });
      document.addEventListener("pointerup", this.onPointerUp, {
        passive: false,
      });
      document.addEventListener("pointercancel", this.onPointerCancel);
      document.addEventListener("touchmove", this.onTouchMove, {
        passive: false,
      });
      document.addEventListener("touchend", this.onTouchEnd, {
        passive: false,
      });
      document.addEventListener("touchcancel", this.onTouchEnd, {
        passive: false,
      });
    }

    hasRelativeDesktopPointer() {
      return this.state.mobileControlMode === "relative" && this.state.desktopPointerCalibrated &&
        (this.state.pointerLocked || this.state.pointerLockFailed || this.pressedMouseButtons.size > 0);
    }

    // Once the viewport follows the remote cursor, the Pointer Lock position is
    // still needed for local controls, but no longer identifies the remote pixel.
    mapDesktopPointer(x, y) {
      if (!this.state.edgePanned || !this.hasRelativeDesktopPointer()) this.updateNormalizedFromClient(x, y);
    }

    onPointerDown(event) {
      if (this.viewOnly || event.pointerType === "touch" || !this.isChannelOpen()) return;

      const button = typeof event.button === "number" ? event.button : 0;
      if (button < 0 || button > 2) return;
      if (this.state.pointerLocked && this.lockedPanel.down(event)) return;
      const { x, y } = this.getPointerPosition(event);
      this.ensureVideoRect();
      if (this.state.draggingPanel || this.isInsidePanel(x, y)) return;
      if (this.virtualMouse.hotspot) {
        event.preventDefault();
        this.elements.video.focus?.({ preventScroll: true });
        if (button === 0) {
          this.fixedPointerDrag = { id: event.pointerId, x, y, moved: false };
          if (event.pointerId != null) this.elements.video.setPointerCapture?.(event.pointerId);
        } else {
          this.pressedMouseButtons.add(button);
          this.sendPhysicalButton(button, true);
        }
        return;
      }
      if (!this.isInsideVideo(x, y) && !(this.state.edgePanned && this.hasRelativeDesktopPointer())) return;

      event.preventDefault?.();
      this.state.lastTap = null;
      this.elements.video.focus?.({ preventScroll: true });
      this.mapDesktopPointer(x, y);
      if (!this.state.pointerLocked) {
        this.state.lastPointerPos = { x, y };
        // Save the real click before Pointer Lock freezes client coordinates.
        this.state.lockedPointerPos = { x, y };
        if (!this.state.desktopPointerCalibrated) {
          this.state.desktopPointerCalibrated = true;
          this.sendMouseAction({
            ...this.state.normalizedPos,
            flag: MouseFlag.move,
          });
        }
        if (this.state.mobileControlMode === "relative") this.requestPointerLock();
        if (event.pointerId != null) {
          try {
            this.elements.video.setPointerCapture(event.pointerId);
          } catch (err) {
            // The pointer may have been locked or cancelled in the meantime.
          }
        }
      }

      this.pressedMouseButtons.add(button);
      this.sendPhysicalButton(button, true);
    }

    onPointerMove(event) {
      if (this.viewOnly || event.pointerType === "touch" || !this.isChannelOpen()) return;
      const previous = this.state.pointerLocked ? this.state.lockedPointerPos : this.state.lastPointerPos;
      if (this.state.pointerLocked) {
        this.updateLockedPointer(event.movementX, event.movementY);
        if (this.lockedPanel.move(event)) return;
      }
      if (this.isDraggingAnyElement() || this.virtualPresses.size || this.state.pinchZoomActive) return;
      if (this.virtualMouse.hotspot) {
        const drag = this.fixedPointerDrag;
        if (!drag || drag.id !== event.pointerId) return;
        const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
        if (!drag.moved && Math.hypot(dx, dy) < 4) return;
        drag.moved = true;
        drag.x = event.clientX;
        drag.y = event.clientY;
        this.ensureVideoRect();
        this.virtualMouse.panDesktop(dx, dy);
        this.sendTouchMouseAction(MouseFlag.move);
        return;
      }
      // Relative control starts with a click and pauses again when Esc releases the lock.
      if (!this.state.pointerLocked && !this.state.lastPointerPos &&
          !this.state.pointerLockFailed && this.state.mobileControlMode === "relative") return;
      const { x, y } = this.getPointerPosition(event);
      this.ensureVideoRect();
      if (!this.state.videoRect) return;
      // Web video frames already include the host cursor. Keep the browser
      // pointer available over letterboxing and local controls.
      if (!this.state.pointerLocked) this.elements.video.style.cursor = this.isInsideVideo(x, y) ? "none" : "";
      const useClientDelta = previous && !this.state.pointerLocked;
      const dx = useClientDelta ? x - previous.x : event.movementX;
      const dy = useClientDelta ? y - previous.y : event.movementY;
      const relative = this.hasRelativeDesktopPointer();
      if (!this.state.pointerLocked) this.state.lastPointerPos = { x, y };
      if (!this.pressedMouseButtons.size) {
        if (this.isInsidePanel(x, y)) return;
        const crossingEdge = relative && (this.state.edgePanned || this.isInsideVideo(x - dx, y - dy));
        if (!this.isInsideVideo(x, y) && !crossingEdge) return;
      }
      this.state.lastTap = null;
      if (relative && Number.isFinite(dx) && Number.isFinite(dy)) {
        if (previous && !this.state.edgePanned) this.updateNormalizedFromClient(previous.x, previous.y);
        this.moveRelativePointer(dx, dy);
      } else {
        if (this.isInsideVideo(x, y)) this.panAboveKeyboard(x, y);
        this.updateNormalizedFromClient(x, y);
      }
      this.sendMouseAction({
        ...this.state.normalizedPos,
        flag: MouseFlag.move,
      });
    }

    onPointerUp(event) {
      if (event.pointerType === "touch") return;
      if (this.state.pointerLocked && this.lockedPanel.up(event)) return;
      const button = typeof event.button === "number" ? event.button : 0;
      if (this.virtualMouse.hotspot) {
        if (button === 0 && this.fixedPointerDrag && this.fixedPointerDrag.id === event.pointerId) {
          const { moved } = this.fixedPointerDrag;
          this.fixedPointerDrag = null;
          if (!moved) {
            this.sendTouchMouseAction(MouseFlag.left_down);
            this.sendTouchMouseAction(MouseFlag.left_up);
          }
        } else if (this.pressedMouseButtons.delete(button)) {
          this.sendPhysicalButton(button, false);
        }
        return;
      }
      // A press in the black border or local UI must not release/click remotely.
      if (!this.pressedMouseButtons.has(button)) return;
      const { x, y } = this.getPointerPosition(event);
      this.ensureVideoRect();
      this.mapDesktopPointer(x, y);
      this.pressedMouseButtons.delete(button);
      try {
        this.elements.video?.releasePointerCapture?.(event.pointerId ?? 0);
      } catch (err) {
        // Pointer Lock or cancellation may already have released capture.
      }
      this.state.lastPointerPos = null;
      this.sendPhysicalButton(button, false);
    }

    onPointerCancel(event) {
      if (event.pointerType === "touch") return;
      this.fixedPointerDrag = null;
      this.lockedPanel.reset();
      this.trackVirtualPresses(event, true);
      this.releaseMouseButtons();
    }

    onWheel(event) {
      if (this.viewOnly) return;
      if (this.state.pointerLocked && this.lockedPanel.wheel(event)) return;
      const { x, y } = this.getPointerPosition(event);
      this.ensureVideoRect();
      if (this.isInsidePanel(x, y)) return;
      if (!this.virtualMouse.hotspot && !this.isInsideVideo(x, y) && !(this.state.edgePanned && this.hasRelativeDesktopPointer())) return;

      const isHorizontalWheel = event.deltaY === 0;
      // The host expects wheel notches and treats positive vertical steps as up.
      const step = Math.sign(isHorizontalWheel ? event.deltaX : -event.deltaY);
      if (!step) return;
      event.preventDefault();
      const now = Date.now();
      if (now - this.state.lastWheelAt < 50) return;
      this.state.lastWheelAt = now;
      this.state.lastTap = null;
      if (this.virtualMouse.hotspot) {
        this.sendTouchMouseAction(isHorizontalWheel ? MouseFlag.wheel_horizontal : MouseFlag.wheel_vertical, step);
        return;
      }
      this.mapDesktopPointer(x, y);
      this.sendMouseAction({
        ...this.state.normalizedPos,
        flag: isHorizontalWheel
          ? MouseFlag.wheel_horizontal
          : MouseFlag.wheel_vertical,
        scroll: step,
      });
    }

    onTouchStart(event) {
      if (!event.changedTouches?.length || this.isDraggingAnyElement()) return;
      this.ensureVideoRect();
      if (!this.state.videoRect) return;

      const touches = Array.from(event.changedTouches);
      // Pinch and pan belong to the entire viewport, including the letterbox.
      const surface = this.visibleViewport();
      if (touches.some(touch => !containsPoint(surface, touch.clientX, touch.clientY) ||
          this.isInsidePanel(touch.clientX, touch.clientY))) {
        if (this.state.touchGesture) this.state.touchGesture.cancelled = true;
        return;
      }

      event.preventDefault();
      const absolute = !this.virtualMouse.hotspot && this.state.mobileControlMode === "absolute";
      const absoluteMargin = absolute && touches.some(touch => !this.isInsideVideo(touch.clientX, touch.clientY));
      if (!this.state.touchGesture) {
        this.state.touchGesture = {
          startedAt: Date.now(),
          points: new Map(),
          moved: false,
          viewportOnly: this.viewOnly || absoluteMargin,
          cancelled: this.virtualPresses.size > 0 ||
            (!this.virtualMouse.bounds && !this.isInsideVideo(touches[0].clientX, touches[0].clientY)),
        };
        const touch = touches[0];
        this.state.touchLastPos = { x: touch.clientX, y: touch.clientY };
        if (absolute && !this.state.touchGesture.viewportOnly && !this.virtualPresses.size) {
          this.updateNormalizedFromClient(touch.clientX, touch.clientY);
          const last = this.state.lastTap, rect = this.state.videoRect;
          if (touches.length === 1 && last && Date.now() - last.time < TAP_MAX_DURATION &&
              Math.hypot(touch.clientX - (rect.left + last.point.x * rect.width),
                         touch.clientY - (rect.top + last.point.y * rect.height)) <= DOUBLE_TAP_RADIUS) {
            this.state.normalizedPos = { ...last.point };
            this.state.touchGesture.snappedToLastTap = true;
          }
          this.sendMouseAction({
            ...this.state.normalizedPos,
            flag: MouseFlag.move,
          });
        }
      }
      const gesture = this.state.touchGesture;
      if (absoluteMargin) {
        gesture.cancelled = true;
        gesture.snappedToLastTap = false;
      }
      for (const touch of touches) {
        gesture.points.set(touch.identifier, {
          x: touch.clientX,
          y: touch.clientY,
        });
      }
      if (
        gesture.points.size > 2 ||
        Array.from(event.touches).some((touch) => !gesture.points.has(touch.identifier))
      ) {
        gesture.cancelled = true;
      }

      if (gesture.points.size > 1) {
        if (gesture.snappedToLastTap) {
          const first = gesture.points.values().next().value;
          this.updateNormalizedFromClient(first.x, first.y);
          this.sendTouchMouseAction(MouseFlag.move);
          gesture.snappedToLastTap = false;
        }
        this.state.touchLastPos = null;
        this.state.lastTap = null;
        this.onPinchStart(event);
      }
    }

    updateTouchGesture(touches) {
      const gesture = this.state.touchGesture;
      if (!gesture) return;
      // A small symmetric pinch can leave both fingers inside the tap tolerance.
      if (
        this.state.pinchZoomActive && gesture.points.size === 2 && touches.length === 2 &&
        gesture.points.has(touches[0].identifier) && gesture.points.has(touches[1].identifier)
      ) {
        const span = this.getTouchDistance(touches[0], touches[1]);
        if (Math.abs(span - this.state.initialPinchDistance) >= PINCH_SPAN_TOLERANCE) {
          gesture.moved = true;
          gesture.cancelled = true;
        }
      }
      const surface = this.viewOnly || this.virtualMouse.hotspot || this.state.mobileControlMode === "relative" ? this.visibleViewport() : this.state.videoRect;
      for (const touch of Array.from(touches)) {
        const start = gesture.points.get(touch.identifier);
        if (!start) {
          gesture.cancelled = true;
          continue;
        }
        if (
          Math.hypot(touch.clientX - start.x, touch.clientY - start.y) >
          TAP_MOVE_TOLERANCE
        ) {
          gesture.moved = true;
          gesture.cancelled = true;
        }
        if (
          this.isInsidePanel(touch.clientX, touch.clientY) ||
          !containsPoint(surface, touch.clientX, touch.clientY)
        ) {
          gesture.cancelled = true;
        }
      }
      if (this.isDraggingAnyElement() || this.virtualPresses.size) {
        gesture.cancelled = true;
      }
    }

    onTouchMove(event) {
      const gesture = this.state.touchGesture;
      if (!gesture) return;
      event.preventDefault();
      this.ensureVideoRect();
      if (!this.state.videoRect) return;
      this.updateTouchGesture(event.touches);

      // Do not resume single-finger movement until every finger has lifted.
      if (gesture.points.size > 1) {
        if (
          gesture.moved && event.touches.length === 2 &&
          Array.from(event.touches).every((touch) => gesture.points.has(touch.identifier))
        ) {
          this.onPinchMove(event);
        }
        return;
      }

      if (gesture.viewportOnly) return;
      const touch = Array.from(event.touches).find((touch) =>
        gesture.points.has(touch.identifier),
      );
      if (!touch || this.isDraggingAnyElement()) return;

      if (!gesture.moved) return;
      if (!this.virtualMouse.hotspot && this.state.mobileControlMode === "absolute" && !this.virtualPresses.size) {
        if (!this.isInsideVideo(touch.clientX, touch.clientY) || this.isInsidePanel(touch.clientX, touch.clientY)) return;
        this.panAboveKeyboard(touch.clientX, touch.clientY);
        this.updateNormalizedFromClient(touch.clientX, touch.clientY);
      } else if (this.state.touchLastPos) {
        const deltaX = touch.clientX - this.state.touchLastPos.x;
        const deltaY = touch.clientY - this.state.touchLastPos.y;
        if (this.virtualMouse.hotspot) this.virtualMouse.panDesktop(deltaX, deltaY);
        else this.moveRelativePointer(deltaX, deltaY);
      }
      this.state.touchLastPos = { x: touch.clientX, y: touch.clientY };
      this.sendTouchMouseAction(MouseFlag.move);
    }

    onTouchEnd(event) {
      const gesture = this.state.touchGesture;
      if (!gesture) return;
      this.ensureVideoRect();
      this.updateTouchGesture(Array.from(event.touches).concat(Array.from(event.changedTouches)));
      if (!Array.from(event.changedTouches).some((touch) =>
        gesture.points.has(touch.identifier),
      )) return;

      event.preventDefault();
      if (event.type === "touchcancel") gesture.cancelled = true;
      this.onPinchEnd(event);
      if (Array.from(event.touches).some((touch) =>
        gesture.points.has(touch.identifier),
      )) return;

      this.state.touchGesture = null;
      this.state.touchLastPos = null;
      const now = Date.now();
      if (gesture.cancelled || now - gesture.startedAt > TAP_MAX_DURATION) {
        this.state.lastTap = null;
        return;
      }

      // Wait for all fingers so a two-finger tap never sends a left click first.
      const button = gesture.points.size === 2 ? 2 : 0;
      if (!this.viewOnly) {
        this.sendTouchMouseAction(this.buttonToFlag(button, true));
        this.sendTouchMouseAction(this.buttonToFlag(button, false));
      }

      if (button === 0 && !this.virtualMouse.hotspot) {
        const first = gesture.points.values().next().value, last = this.state.lastTap;
        if (last && now - last.time < TAP_MAX_DURATION &&
            Math.hypot(first.x - last.x, first.y - last.y) <= DOUBLE_TAP_RADIUS) {
          this.resetZoom();
        } else {
          this.state.lastTap = { ...first, time: now, point: { ...this.state.normalizedPos } };
        }
      }
    }

    buttonToFlag(button, isDown) {
      const mapping = {
        0: { down: MouseFlag.left_down, up: MouseFlag.left_up },
        1: { down: MouseFlag.middle_down, up: MouseFlag.middle_up },
        2: { down: MouseFlag.right_down, up: MouseFlag.right_up },
      };
      const record = mapping[button] || mapping[0];
      return isDown ? record.down : record.up;
    }

    requestPointerLock() {
      const video = this.elements.video;
      if (typeof video?.requestPointerLock !== "function") {
        this.onPointerLockError();
        return;
      }
      const channel = this.dataChannel;
      const onFailure = () => {
        if (this.dataChannel === channel) this.onPointerLockError();
      };
      try {
        // Older browsers return void; newer ones can reject asynchronously.
        video.requestPointerLock()?.catch?.(onFailure);
      } catch (err) {
        onFailure();
      }
    }

    ensureVideoRect() {
      const { video } = this.elements;
      if (!video) return;
      this.state.videoRect = this.getRenderedVideoContentRect(video);
    }

    getRenderedVideoContentRect(video, rect = video.getBoundingClientRect()) {
      const videoWidth = video.videoWidth || 0;
      const videoHeight = video.videoHeight || 0;
      if (!videoWidth || !videoHeight || !rect.width || !rect.height) {
        return rect;
      }

      const objectFit = window.getComputedStyle?.(video).objectFit || "fill";
      if (objectFit !== "contain" && objectFit !== "scale-down") {
        return rect;
      }

      // object-fit: contain can leave letterbox space inside the element.
      const containScale = Math.min(
        rect.width / videoWidth,
        rect.height / videoHeight,
      );
      const scale =
        objectFit === "scale-down" ? Math.min(1, containScale) : containScale;
      const width = videoWidth * scale;
      const height = videoHeight * scale;

      const left = rect.left + (rect.width - width) / 2;
      const top = rect.top + (rect.height - height) / 2;

      return {
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
      };
    }

    isInsideVideo(clientX, clientY) {
      return containsPoint(this.state.videoRect, clientX, clientY);
    }

    isInsidePanel(clientX, clientY) {
      const hit = document.elementFromPoint?.(clientX, clientY);
      if (hit?.closest?.(LOCAL_CONTROLS)) return true;
      const panel = document.getElementById("connected-panel");
      if (!panel || panel.hidden) return false;
      const rect = panel.getBoundingClientRect();
      return clientX >= rect.left && clientX <= rect.right &&
        clientY >= rect.top && clientY <= rect.bottom;
    }

    updateNormalizedFromClient(clientX, clientY) {
      if (!this.state.videoRect) return;
      this.state.normalizedPos = {
        x: clamp01(
          (clientX - this.state.videoRect.left) / this.state.videoRect.width,
        ),
        y: clamp01(
          (clientY - this.state.videoRect.top) / this.state.videoRect.height,
        ),
      };
    }

    bindKeyboardListeners() {
      document.addEventListener(
        "keydown",
        (event) => {
          if (this.viewOnly || !this.isChannelOpen()) return;
          if (this.isLocalKeyboardTarget(event.target)) return;
          const source = physicalKey(event);
          const id = event.code || source;
          const target = this.keyReplacements.get(source);
          const remapped = target !== undefined || [...this.physicalPresses.values()].some(press => press.mapped);
          if (window.CrossDeskClipboard?.handleKeyDown(event, remapped)) return;

          if (event.cancelable) {
            event.preventDefault();
          }

          if (event.repeat || this.physicalPresses.has(id)) return;
          const key = target ?? (event.keyCode || event.which || source);
          if (!key) return;
          this.physicalPresses.set(id, { key, mapped: target !== undefined });
          if (this.pressedKeyboardKeys.has(key)) return;
          this.pressedKeyboardKeys.add(key);
          this.sendKeyboardAction(key, true);
        },
        { capture: true },
      );

      document.addEventListener(
        "keyup",
        (event) => {
          if (this.viewOnly || !this.isChannelOpen()) return;
          const id = event.code || physicalKey(event);
          // A clipboard paste may have restored a modifier without a new keydown.
          const key = this.physicalPresses.get(id)?.key ?? (event.keyCode || event.which);
          this.physicalPresses.delete(id);
          if ([...this.physicalPresses.values()].some(press => press.key === key) ||
              !this.pressedKeyboardKeys.delete(key)) return;

          if (event.cancelable) {
            event.preventDefault();
          }

          this.sendKeyboardAction(key, false);
        },
        { capture: true },
      );
    }

    setMouseMode(mode) {
      if (mode !== "absolute" && mode !== "relative") return;
      this.cancelLocalInput();
      this.state.mobileControlMode = mode;
      try {
        window.localStorage.setItem(MOUSE_MODE_STORAGE_KEY, mode);
      } catch (_) { /* Keep the selection in memory when storage is unavailable. */ }
      this.state.lastPointerPos = null;
      this.state.pointerLockFailed = false;
      this.elements.video.style.cursor = "";
      if (mode === "absolute" && this.state.pointerLocked) document.exitPointerLock?.();
    }

    setupVirtualMouse() {
      const isDesktop = window.matchMedia(
        "(hover: hover) and (pointer: fine)",
      ).matches;

      this.state.isMobile = !isDesktop;

      const { virtualLeftBtn, virtualRightBtn, virtualWheel } = this.elements;
      for (const [button, key] of [[virtualLeftBtn, 0], [virtualRightBtn, 2], [virtualWheel, 1]]) {
        if (!button) continue;
        const start = event => {
          if (this.viewOnly || !this.isChannelOpen() || this.isDraggingAnyElement() ||
              this.virtualPresses.has(button) || (event.button != null && event.button !== 0)) return;
          const point = event.targetTouches?.[0] || event.changedTouches?.[0] || event;
          event.preventDefault();
          this.state.lastTap = null;
          const press = { key, id: point.identifier, x: point.clientX, y: point.clientY,
            startX: point.clientX, remainder: 0, down: false, holdTimer: null };
          this.virtualPresses.set(button, press);
          button.classList?.add("is-pressed");
          if (this.state.touchGesture) this.state.touchGesture.cancelled = true;
          if (key === 1) {
            press.holdTimer = setTimeout(() => {
              press.holdTimer = null;
              this.pressVirtualButton(press);
            }, MIDDLE_HOLD_MS);
          } else this.pressVirtualButton(press);
        };
        button.addEventListener("touchstart", start, { passive: false });
        // Blur or a mode change may clear the press before lift. Still suppress
        // the browser's compatibility mouse click for that cancelled touch.
        button.addEventListener("touchend", event => event.preventDefault(), { passive: false });
        button.addEventListener("mousedown", start);
        // Keyboard and assistive activations have no preceding mouse down/up.
        button.addEventListener("click", event => {
          if (event.detail !== 0 || !this.isChannelOpen() || this.virtualPresses.has(button) ||
              this.pressedMouseButtons.has(key)) return;
          this.sendTouchMouseAction(this.buttonToFlag(key, true));
          this.sendTouchMouseAction(this.buttonToFlag(key, false));
        });
      }
      virtualWheel?.addEventListener("keydown", event => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        this.stepVirtualWheel(event.key === "ArrowUp" ? -1 : 1);
      });
      virtualWheel?.addEventListener("wheel", event => {
        event.preventDefault();
        if (event.deltaY) this.stepVirtualWheel(Math.sign(event.deltaY));
      }, { passive: false });
      for (const type of ["touchmove", "mousemove", "touchend", "touchcancel", "mouseup"]) {
        const ending = type !== "touchmove" && type !== "mousemove";
        document.addEventListener(type, event => {
          if (type !== "mouseup" || event.button === 0) this.trackVirtualPresses(event, ending);
        }, { passive: false });
      }
    }

    setupVirtualKeyboard() {
      // Keyboard header buttons
      if (this.elements.keyboardClose) {
        this.elements.keyboardClose.addEventListener("click", () => {
          this.hideVirtualKeyboard();
        });
      }

      // Bind keyboard key events
      const keyboardKeys = document.querySelectorAll(".keyboard-key");
      keyboardKeys.forEach((key) => {
        const handleKeyDown = (e) => {
          e.preventDefault();
          this.handleVirtualKeyPress(key, true);
        };
        const handleKeyUp = (e) => {
          e.preventDefault();
          this.handleVirtualKeyPress(key, false);
          // Remove focus after a short delay to ensure it happens after all event handlers
          setTimeout(() => {
            if (document.activeElement === key) {
              key.blur();
            }
            // Force remove any inline styles that might persist
            key.style.backgroundColor = "";
            key.style.transform = "";
            key.style.boxShadow = "";
          }, 0);
        };

        key.addEventListener("mousedown", handleKeyDown);
        key.addEventListener("mouseup", handleKeyUp);
        key.addEventListener("mouseleave", handleKeyUp);
        key.addEventListener("touchstart", handleKeyDown, { passive: false });
        key.addEventListener("touchend", handleKeyUp, { passive: false });
        key.addEventListener("touchcancel", handleKeyUp, { passive: false });

        // Store key element reference for cleanup
        key._keyboardKeyRef = key;
      });
    }

    toggleVirtualKeyboard() {
      if (!this.elements.virtualKeyboard) return;
      const isVisible = this.elements.virtualKeyboard.style.display !== "none";
      if (isVisible) {
        this.hideVirtualKeyboard();
      } else {
        this.showVirtualKeyboard();
      }
    }

    showVirtualKeyboard() {
      this.focusPress = null;
      this.pendingFocus = null;
      if (!this.elements.virtualKeyboard) return;
      this.elements.virtualKeyboard.style.display = "block";
      window.CrossDeskSessionControls?.layout();
    }

    hideVirtualKeyboard() {
      this.focusPress = null;
      this.pendingFocus = null;
      this.releaseVirtualKeys();
      if (!this.elements.virtualKeyboard || this.elements.virtualKeyboard.style.display === "none") return;
      this.elements.virtualKeyboard.style.display = "none";
      window.CrossDeskSessionControls?.layout();
    }

    handleVirtualKeyPress(keyElement, isDown) {
      if (isDown && (this.viewOnly || !this.isChannelOpen())) return;
      const keyCode = parseInt(keyElement.getAttribute("data-keycode"), 10);
      if (isNaN(keyCode)) return;

      if (isDown) {
        // Clear any existing timer for this key
        this.stopRepeat(this.virtualKeyTimers, keyElement);

        // Send initial keydown
        this.sendKeyboardAction(keyCode, true);

        // Visual feedback - pressed state
        keyElement.style.backgroundColor = "rgba(180, 180, 180, 0.95)";
        keyElement.style.transform = "scale(0.92)";
        keyElement.style.boxShadow = "0 1px 2px rgba(0, 0, 0, 0.3)";

        // Store timer info for this key
        const timerInfo = {
          longPressTimer: null,
          repeatTimer: null,
        };

        // Set up long press detection
        timerInfo.longPressTimer = setTimeout(() => {
          // After 300ms, start repeating
          timerInfo.repeatTimer = setInterval(() => {
            if (this.isChannelOpen()) {
              this.sendKeyboardAction(keyCode, true);
              // Send keyup immediately after keydown for repeat
              setTimeout(() => {
                this.sendKeyboardAction(keyCode, false);
              }, 30);
            }
          }, 100); // Repeat every 100ms
        }, 300); // Long press threshold: 300ms

        this.virtualKeyTimers.set(keyElement, timerInfo);
      } else {
        if (!this.virtualKeyTimers.has(keyElement)) return;
        // Stop repeating
        this.stopRepeat(this.virtualKeyTimers, keyElement);

        // Send keyup
        this.sendKeyboardAction(keyCode, false);

        // Visual feedback - released state - clear inline styles to restore CSS
        // Use setTimeout to ensure this happens after browser default styles are applied
        setTimeout(() => {
          // Remove focus to prevent browser default focus styles
          if (document.activeElement === keyElement) {
            keyElement.blur();
          }
          // Force clear all inline styles
          keyElement.style.backgroundColor = "";
          keyElement.style.transform = "";
          keyElement.style.boxShadow = "";
          keyElement.style.outline = "";
        }, 0);
      }
    }

    releaseVirtualKeys() {
      for (const key of [...this.virtualKeyTimers.keys()]) this.handleVirtualKeyPress(key, false);
    }

    cancelLocalInput() {
      this.focusPress = null;
      this.pendingFocus = null;
      this.fixedPointerDrag = null;
      this.state.lastTap = null;
      window.CrossDeskClipboard?.cancelPaste();
      for (const [button, press] of this.virtualPresses) this.releaseVirtualPress(button, press);
      this.releaseMouseButtons();
      this.releaseKeyboardKeys();
      this.releaseVirtualKeys();
      this.clearPendingMotion();
      this.state.touchGesture = null;
      this.state.touchLastPos = null;
      this.state.pinchZoomActive = false;
    }

    stopRepeat(timers, element) {
      const timer = timers.get(element);
      if (!timer) return;
      clearTimeout(timer.longPressTimer);
      clearInterval(timer.repeatTimer);
      timers.delete(element);
    }

    advanceWheel(distance) {
      this.wheelPhase = (this.wheelPhase + distance * 0.65) % 5;
      this.elements.virtualWheel.style.setProperty("--wheel-offset", this.wheelPhase + "px");
    }

    sendWheelSteps(steps) {
      // One remote wheel unit for every 10 CSS pixels. Down is negative on the host.
      for (let i = 0; i < Math.min(Math.abs(steps), 32); i++) {
        this.sendTouchMouseAction(MouseFlag.wheel_vertical, -Math.sign(steps));
      }
    }

    stepVirtualWheel(direction) {
      this.advanceWheel(direction * WHEEL_STEP);
      this.sendWheelSteps(direction);
    }

    pressVirtualButton(press) {
      press.down = true;
      if (!this.pressedMouseButtons.has(press.key)) {
        this.sendTouchMouseAction(this.buttonToFlag(press.key, true));
      }
    }

    cancelMiddleHold(press) {
      if (press.holdTimer === null) return;
      clearTimeout(press.holdTimer);
      press.holdTimer = null;
    }

    trackVirtualPresses(event, ending) {
      for (const [button, press] of this.virtualPresses) {
        const point = event.changedTouches
          ? Array.from(event.changedTouches).find(touch => touch.identifier === press.id)
          : press.id === undefined ? event : null;
        if (!point) continue;
        event.preventDefault();
        const cancelled = event.type === "touchcancel" || event.type === "pointercancel" ||
          event.crossdeskPointerCancelled;
        if (cancelled || (ending && press.key !== 1)) {
          this.releaseVirtualPress(button, press);
          continue;
        }
        const dx = point.clientX - press.x, dy = point.clientY - press.y;
        press.x = point.clientX;
        press.y = point.clientY;
        if (!press.down) {
          this.advanceWheel(dy);
          press.remainder += dy;
          const steps = Math.trunc(press.remainder / WHEEL_STEP);
          if (steps || Math.abs(press.x - press.startX) >= WHEEL_STEP) this.cancelMiddleHold(press);
          press.remainder -= steps * WHEEL_STEP;
          this.sendWheelSteps(steps);
        } else if (dx || dy) {
          this.ensureVideoRect();
          if (this.virtualMouse.bounds) {
            this.virtualMouse.moveBy(dx, dy);
          } else {
            this.moveRelativePointer(dx * 2, dy * 2);
            this.sendMouseAction({ ...this.state.normalizedPos, flag: MouseFlag.move });
          }
        }
        if (ending) {
          if (press.holdTimer !== null) this.pressVirtualButton(press);
          this.releaseVirtualPress(button, press);
        }
      }
    }

    releaseVirtualPress(button, press) {
      this.cancelMiddleHold(press);
      if (press.down && !this.pressedMouseButtons.has(press.key)) {
        this.sendTouchMouseAction(this.buttonToFlag(press.key, false));
      }
      this.virtualPresses.delete(button);
      button.classList?.remove("is-pressed");
    }

    showPointerLockToast(text, duration = 2500) {
      let toast = document.getElementById("pointerlock-toast");
      if (!toast) {
        toast = document.createElement("div");
        toast.id = "pointerlock-toast";
        Object.assign(toast.style, {
          position: "fixed",
          left: "50%",
          bottom: "24px",
          transform: "translateX(-50%)",
          background: "rgba(0,0,0,0.75)",
          color: "#fff",
          padding: "8px 12px",
          borderRadius: "6px",
          fontSize: "13px",
          zIndex: "9999",
          pointerEvents: "none",
          opacity: "1",
          transition: "opacity 0.2s",
        });
        document.body.appendChild(toast);
      }
      toast.textContent = text;
      toast.style.opacity = "1";
      if (this.state.pointerLockToastTimer) {
        clearTimeout(this.state.pointerLockToastTimer);
      }
      this.state.pointerLockToastTimer = setTimeout(() => {
        toast.style.opacity = "0";
        this.state.pointerLockToastTimer = null;
      }, duration);
    }

    handleExternalMouseEvent(event) {
      if (!event || !event.type) return;
      // Don't handle mouse events while dragging UI elements
      if (this.isDraggingAnyElement()) {
        return;
      }
      switch (event.type) {
        case "mousedown":
          this.onPointerDown(event);
          break;
        case "mouseup":
          this.onPointerUp(event);
          break;
        case "mousemove":
          this.onPointerMove(event);
          break;
        case "wheel":
          this.onWheel(event);
          break;
        default:
          break;
      }
    }

    isDraggingAnyElement() {
      return this.state.draggingPanel;
    }

    setDraggingPanel(isDragging) {
      this.state.draggingPanel = isDragging;
    }

    // Calculate distance between two touch points
    getTouchDistance(touch1, touch2) {
      const dx = touch2.clientX - touch1.clientX;
      const dy = touch2.clientY - touch1.clientY;
      return Math.sqrt(dx * dx + dy * dy);
    }

    // Get center point between two touches
    getTouchCenter(touch1, touch2) {
      return {
        x: (touch1.clientX + touch2.clientX) / 2,
        y: (touch1.clientY + touch2.clientY) / 2,
      };
    }

    // Pinch zoom handlers
    onPinchStart(event) {
      if (event.touches.length === 2) {
        event.preventDefault();
        event.stopPropagation();
        this.state.pinchZoomActive = true;
        const touch1 = event.touches[0];
        const touch2 = event.touches[1];
        this.state.initialPinchDistance = this.getTouchDistance(touch1, touch2);
        this.state.initialScale = this.state.currentScale;
        // Record initial center point and translate for panning
        this.state.initialPinchCenter = this.getTouchCenter(touch1, touch2);
        this.state.initialTranslateX = this.state.currentTranslateX;
        this.state.initialTranslateY = this.state.currentTranslateY;
      }
    }

    onPinchMove(event) {
      // Check for two touches first, even if pinchZoomActive is false (might have started with one touch)
      if (event.touches.length === 2) {
        if (!this.state.pinchZoomActive) {
          // Start pinch zoom if not already active
          this.state.pinchZoomActive = true;
          const touch1 = event.touches[0];
          const touch2 = event.touches[1];
          this.state.initialPinchDistance = this.getTouchDistance(
            touch1,
            touch2,
          );
          this.state.initialScale = this.state.currentScale;
          this.state.initialPinchCenter = this.getTouchCenter(touch1, touch2);
          this.state.initialTranslateX = this.state.currentTranslateX;
          this.state.initialTranslateY = this.state.currentTranslateY;
        }

        event.preventDefault();
        event.stopPropagation();

        const touch1 = event.touches[0];
        const touch2 = event.touches[1];
        const currentDistance = this.getTouchDistance(touch1, touch2);
        const currentCenter = this.getTouchCenter(touch1, touch2);

        // Calculate scale factor
        const scaleFactor = Math.max(PINCH_SPAN_TOLERANCE, currentDistance) /
          Math.max(PINCH_SPAN_TOLERANCE, this.state.initialPinchDistance);
        const newScale = this.state.initialScale * scaleFactor;

        // Limit scale between 1.0x (initial size) and 3x
        const clampedScale = Math.max(1.0, Math.min(3.0, newScale));
        // A two-finger pan at fit may slightly change the distance between fingers.
        if (this.virtualMouse.fixedPointer && this.state.initialScale === 1 && this.state.currentScale === 1 &&
            Math.abs(currentDistance - this.state.initialPinchDistance) < PINCH_SPAN_TOLERANCE) {
          this.state.freelyPanned = true;
          this.setViewport(1, this.state.initialTranslateX + currentCenter.x - this.state.initialPinchCenter.x,
            this.state.initialTranslateY + currentCenter.y - this.state.initialPinchCenter.y);
        } else if (clampedScale === 1) {
          this.state.freelyPanned = false;
          this.state.edgePanned = false;
          this.setViewport(1, 0, 0);
        } else if (this.virtualMouse.fixedPointer) {
          const container = this.elements.videoContainer.getBoundingClientRect();
          const centerX = container.left + container.width / 2, centerY = container.top + container.height / 2;
          const ratio = clampedScale / this.state.initialScale;
          this.setViewport(clampedScale,
            currentCenter.x - centerX - (this.state.initialPinchCenter.x - centerX - this.state.initialTranslateX) * ratio,
            currentCenter.y - centerY - (this.state.initialPinchCenter.y - centerY - this.state.initialTranslateY) * ratio);
        } else {
          this.setViewport(clampedScale,
            this.state.initialTranslateX + currentCenter.x - this.state.initialPinchCenter.x,
            this.state.initialTranslateY + currentCenter.y - this.state.initialPinchCenter.y);
        }
      } else if (this.state.pinchZoomActive && event.touches.length < 2) {
        // Pinch ended
        this.state.pinchZoomActive = false;
        this.state.initialPinchDistance = 0;
        this.state.initialPinchCenter = null;
      }
    }

    onPinchEnd(event) {
      if (this.state.pinchZoomActive && event.touches.length < 2) {
        this.state.pinchZoomActive = false;
        this.state.initialPinchDistance = 0;
        this.state.initialPinchCenter = null;
        // The touch gesture remains tracked until the last finger lifts.
      }
    }

    // Both cursor movement and viewport translation use screen-space CSS pixels.
    // Only the normalized cursor position goes over the remote input channel.
    moveRelativePointer(dx, dy) {
      const rect = this.state.videoRect;
      if ((!dx && !dy) || !rect?.width || !rect.height) return;
      const point = this.state.normalizedPos;
      const oldY = rect.top + point.y * rect.height;
      point.x = clamp01(point.x + dx / rect.width);
      point.y = clamp01(point.y + dy / rect.height);
      const view = this.visibleViewport();
      const zoomed = this.state.currentScale > 1;
      const cursorX = rect.left + point.x * rect.width;
      const panX = zoomed ? edgePan(cursorX, view.left, view.right) : 0;
      // Push past the vertical edge of the visible image even at fit scale.
      const top = Math.max(rect.top, view.top), bottom = Math.min(rect.bottom, view.bottom);
      let panY = 0;
      if (top < bottom) {
        if (dy > 0) panY = -clamp(oldY + dy - bottom, 0, dy);
        if (dy < 0) panY = clamp(top - oldY - dy, 0, -dy);
      }
      const usableBottom = this.viewportBottom(view, cursorX + panX);
      if (usableBottom > view.top && (zoomed || usableBottom < view.bottom)) {
        panY += edgePan(rect.top + point.y * rect.height + panY, view.top, usableBottom);
      }
      this.panForPointer(panX, panY);
    }

    visibleViewport(container = this.elements.videoContainer.getBoundingClientRect()) {
      const viewport = window.visualViewport;
      if (!viewport) return container;
      return {
        left: Math.max(container.left, viewport.offsetLeft),
        top: Math.max(container.top, viewport.offsetTop),
        right: Math.min(container.right, viewport.offsetLeft + viewport.width),
        bottom: Math.min(container.bottom, viewport.offsetTop + viewport.height),
      };
    }

    viewportBottom(view, x) {
      const keyboard = this.elements.virtualKeyboard?.getBoundingClientRect();
      if (!keyboard?.height || keyboard.bottom <= view.top ||
          (x !== undefined && (x < keyboard.left || x > keyboard.right))) return view.bottom;
      return clamp(keyboard.top, view.top, view.bottom);
    }

    panAboveKeyboard(x, y) {
      const view = this.visibleViewport();
      const bottom = this.viewportBottom(view, x);
      if (bottom >= view.bottom || y < view.top || y >= bottom) return;
      const rect = this.state.videoRect;
      const dy = clamp(edgePan(y, view.top, bottom),
        Math.min(0, bottom - rect.bottom), Math.max(0, view.top - rect.top));
      this.panForPointer(0, dy);
    }

    panForPointer(dx, dy) {
      if (!dx && !dy) return;
      this.state.edgePanned = true;
      this.setViewport(this.state.currentScale,
        this.state.currentTranslateX + dx, this.state.currentTranslateY + dy);
    }

    constrainViewport() {
      if (this.state.freelyPanned || this.state.edgePanned || this.state.currentScale > 1) {
        this.setViewport(this.state.currentScale, this.state.currentTranslateX, this.state.currentTranslateY);
      }
    }

    setViewport(scale, x, y) {
      const { video, videoContainer } = this.elements;
      const container = videoContainer.getBoundingClientRect();
      if (!container.width || !container.height) return;
      const base = this.getRenderedVideoContentRect(video, container);
      let maxX = base.width * (scale - 1) / 2;
      let maxY = base.height * (scale - 1) / 2, minY = -maxY;
      if (this.state.freelyPanned) {
        maxX = Math.max(0, (container.width + base.width * scale) / 2 - 1);
        maxY = Math.max(0, (container.height + base.height * scale) / 2 - 1);
        minY = -maxY;
      } else if (this.state.edgePanned) {
        if (scale > 1) maxX += POINTER_INSET;
        const view = this.visibleViewport(container);
        const bottom = this.viewportBottom(view);
        const height = base.height * scale;
        const visible = Math.min(height, (bottom - view.top) * 0.2);
        const centerY = base.top + base.height / 2;
        minY = view.top + visible - centerY - height / 2;
        maxY = bottom - visible - centerY + height / 2;
      }
      x = clamp(x, -maxX, maxX);
      y = clamp(y, minY, maxY);
      if (scale === this.state.currentScale && x === this.state.currentTranslateX &&
          y === this.state.currentTranslateY) return;
      this.state.currentScale = scale;
      this.state.currentTranslateX = x;
      this.state.currentTranslateY = y;
      video.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
      this.ensureVideoRect();
      this.virtualMouse.layout();
    }

    resetZoom() {
      const viewChanged = this.state.currentScale !== 1 ||
        this.state.currentTranslateX !== 0 || this.state.currentTranslateY !== 0;
      this.state.lastTap = null;
      this.state.edgePanned = false;
      this.state.freelyPanned = false;
      this.state.currentScale = this.state.initialScale = 1;
      this.state.currentTranslateX = this.state.currentTranslateY = 0;
      this.state.initialTranslateX = this.state.initialTranslateY = 0;
      if (this.elements.video) this.elements.video.style.transform = "";
      if (viewChanged) {
        this.ensureVideoRect();
        this.virtualMouse.layout();
      }
    }
  }

  const control = new ControlManager();

  window.CrossDeskControl = control;
  window.sendRemoteActionAt = (x, y, flag, scroll) =>
    control.sendMouseAction({ x, y, flag, scroll });
  window.sendMouseEvent = (event) => control.handleExternalMouseEvent(event);
})();
