"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");

const controlSource = fs.readFileSync(path.join(__dirname, "../control.js"), "utf8");
const clipboardSource = fs.readFileSync(path.join(__dirname, "../clipboard.js"), "utf8");

function createHarness() {
  const actions = [];
  const rect = { left: 0, top: 0, right: 1000, bottom: 500, width: 1000, height: 500 };
  const surface = () => ({
    style: {},
    listeners: new Map(),
    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(listener);
    },
    dispatch(type, event) {
      for (const listener of this.listeners.get(type) || []) listener(event);
    },
    getBoundingClientRect: () => rect,
    closest: () => null,
    contains(target) { return this === target; },
    setPointerCapture() {},
    releasePointerCapture() {},
  });
  const video = surface();
  const elements = {
    video,
    "video-container": surface(),
    "virtual-left-btn": surface(),
    "virtual-right-btn": surface(),
  };
  const document = Object.assign(surface(), {
    getElementById: (id) => elements[id] || null,
    querySelectorAll: () => [],
    removeEventListener() {},
    hasFocus: () => true,
    visibilityState: "visible",
    activeElement: video,
  });
  const window = {
    matchMedia: () => ({ matches: true }),
    PointerEvent: function PointerEvent() {},
    addEventListener() {},
    removeEventListener() {},
  };
  const context = {
    window,
    document,
    console,
    navigator: {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    TextEncoder,
    TextDecoder,
  };
  vm.runInNewContext(controlSource, context);
  vm.runInNewContext(clipboardSource, context);

  const control = window.CrossDeskControl;
  const clipboard = new window.CrossDeskClipboardSession({
    readyState: "open",
    addEventListener() {},
    send() {},
  });
  window.CrossDeskClipboard = clipboard;
  const channelListeners = new Map();
  control.setDataChannel({
    readyState: "open",
    addEventListener(type, fn) {
      if (!channelListeners.has(type)) channelListeners.set(type, []);
      channelListeners.get(type).push(fn);
    },
    send: (payload) => actions.push(JSON.parse(payload)),
  });

  return {
    control,
    clipboard,
    video,
    document,
    actions,
    emitHostInfo(platform) {
      const payload = JSON.stringify({ type: 3, host_info: { platform } });
      for (const fn of channelListeners.get("message") || []) fn({ data: payload });
    },
    key(type, props) {
      document.dispatch(type, {
        type,
        cancelable: true,
        target: video,
        preventDefault() {},
        ...props,
      });
    },
  };
}

test("Shift tap sends VK_LSHIFT (0xA0) down/up without repeat for IME toggle", () => {
  const h = createHarness();
  try {
    h.key("keydown", { code: "ShiftLeft", key: "Shift", keyCode: 16, shiftKey: true });
    h.key("keydown", { code: "ShiftLeft", key: "Shift", keyCode: 16, shiftKey: true, repeat: true });
    h.key("keyup", { code: "ShiftLeft", key: "Shift", keyCode: 16, shiftKey: false });

    assert.deepEqual(
      h.actions.map((a) => a.keyboard),
      [
        { key_value: 0xA0, flag: 0 },
        { key_value: 0xA0, flag: 1 },
      ],
    );
  } finally {
    h.clipboard.close();
  }
});

test("holding Shift + number/symbol sends VK_LSHIFT and exact symbol VK even with IME keyCode 229", () => {
  const h = createHarness();
  try {
    h.key("keydown", { code: "ShiftLeft", key: "Shift", keyCode: 16, shiftKey: true });
    h.key("keydown", { code: "Digit1", key: "!", keyCode: 49, shiftKey: true });
    h.key("keyup", { code: "Digit1", key: "!", keyCode: 49, shiftKey: true });
    h.key("keydown", { code: "Semicolon", key: ":", keyCode: 229, shiftKey: true });
    h.key("keyup", { code: "Semicolon", key: ":", keyCode: 186, shiftKey: true });
    h.key("keyup", { code: "ShiftLeft", key: "Shift", keyCode: 16, shiftKey: false });

    assert.deepEqual(
      h.actions.map((a) => a.keyboard),
      [
        { key_value: 0xA0, flag: 0 },
        { key_value: 0x31, flag: 0 },
        { key_value: 0x31, flag: 1 },
        { key_value: 0xBA, flag: 0 },
        { key_value: 0xBA, flag: 1 },
        { key_value: 0xA0, flag: 1 },
      ],
    );
  } finally {
    h.clipboard.close();
  }
});

test("synthesizes Shift if already held before focus and clears stuck Shift when shiftKey is false", () => {
  const h = createHarness();
  try {
    h.key("keydown", { code: "Digit2", key: "@", keyCode: 50, shiftKey: true });
    h.key("keyup", { code: "Digit2", key: "@", keyCode: 50, shiftKey: true });
    h.key("keydown", { code: "KeyA", key: "a", keyCode: 65, shiftKey: false });
    h.key("keyup", { code: "KeyA", key: "a", keyCode: 65, shiftKey: false });

    assert.deepEqual(
      h.actions.map((a) => a.keyboard),
      [
        { key_value: 0xA0, flag: 0 },
        { key_value: 0x32, flag: 0 },
        { key_value: 0x32, flag: 1 },
        { key_value: 0xA0, flag: 1 },
        { key_value: 0x41, flag: 0 },
        { key_value: 0x41, flag: 1 },
      ],
    );
  } finally {
    h.clipboard.close();
  }
});

test("Ctrl+V paste uses Cmd+V (0x5B) on macOS hosts and Left Ctrl+V (0xA2) on non-macOS hosts", () => {
  const h = createHarness();
  try {
    h.clipboard.state = "ready";
    h.clipboard.channel = { readyState: "open" };

    h.emitHostInfo("macos");
    assert.equal(h.control.state.remotePlatform, "macos");
    assert.equal(
      h.clipboard.handleKeyDown({ keyCode: 86, ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, repeat: false }),
      true,
    );
    assert.deepEqual(Array.from(h.clipboard.pasteKeys), [0x5B, 86]);

    h.emitHostInfo("windows");
    assert.equal(h.control.state.remotePlatform, "windows");
    assert.equal(
      h.clipboard.handleKeyDown({ keyCode: 86, ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, repeat: false }),
      true,
    );
    assert.deepEqual(Array.from(h.clipboard.pasteKeys), [0xA2, 86]);
  } finally {
    h.clipboard.close();
  }
});
