// Unit tests for the Web camera sharing state machine and chunk protocol.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "camera_share.js"), "utf8");

function createHarness(options = {}) {
  const sent = [];
  const draws = [];
  const timers = new Map();
  let nextTimer = 1;
  let intervalCallback = null;
  let timeoutCallback = null;
  let hidden = false;
  const listeners = new Map();
  let currentStream = null;
  const control = {
    viewOnly: false,
    dataChannel: { readyState: "open", bufferedAmount: 0 },
    isChannelOpen() { return this.dataChannel?.readyState === "open"; },
    send(action) {
      if (!this.isChannelOpen() ||
          (this.viewOnly && (action.type === 0 || action.type === 1))) return false;
      sent.push(action);
      return true;
    },
  };
  const fakeJpeg = Buffer.from(Array.from({ length: options.jpegLength || 6000 },
    (_, index) => index % 251));
  const track = {
    stopped: false,
    onended: null,
    stop() { this.stopped = true; },
    addEventListener() {},
  };
  const elements = {};
  const document = {
    get hidden() { return hidden; },
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    createElement(tag) {
      if (tag === "video") {
        return {
          muted: false, autoplay: false, playsInline: false, readyState: 4,
          videoWidth: 640, videoHeight: 480, srcObject: null,
          async play() {}, pause() {},
        };
      }
      if (tag === "canvas") {
        return {
          width: 0, height: 0,
          getContext() {
            return { drawImage: (...args) => draws.push(args) };
          },
          toBlob(callback, type, quality) {
            assert.equal(type, "image/jpeg");
            assert.ok(quality > 0 && quality <= 1);
            callback(new Blob([fakeJpeg], { type }));
          },
        };
      }
      throw new Error("unexpected element " + tag);
    },
  };
  const navigator = {
    mediaDevices: {
      async getUserMedia(constraints) {
        if (options.permissionError) {
          const error = new Error("denied");
          error.name = options.permissionError;
          throw error;
        }
        assert.equal(constraints.audio, false);
        assert.equal(constraints.video.width.ideal, 640);
        assert.equal(constraints.video.height.ideal, 480);
        currentStream = {
          getTracks: () => [track],
          getVideoTracks: () => [track],
        };
        return currentStream;
      },
    },
  };
  const window = {
    addEventListener(type, listener) {
      if (!listeners.has("win:" + type)) listeners.set("win:" + type, new Set());
      listeners.get("win:" + type).add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get("win:" + type)?.delete(listener);
    },
    CrossDeskControl: control,
    CrossDeskSessionControls: {
      renders: 0,
      renderCamera() { this.renders++; },
    },
  };
  const sandbox = {
    window, document, navigator, console,
    Blob, Uint8Array, ArrayBuffer, Math, Number, String, Object, JSON,
    btoa: (binary) => Buffer.from(binary, "binary").toString("base64"),
    setTimeout(callback, delay) {
      const id = nextTimer++;
      timers.set(id, { callback, delay, type: "timeout" });
      timeoutCallback = callback;
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    setInterval(callback, delay) {
      const id = nextTimer++;
      timers.set(id, { callback, delay, type: "interval" });
      intervalCallback = callback;
      return id;
    },
    clearInterval(id) { timers.delete(id); },
  };
  vm.runInNewContext(source, sandbox, { filename: "camera_share.js" });
  const peer = {};
  const camera = new window.CrossDeskCameraShare(peer);
  return {
    camera, control, sent, draws, timers, window, document, track,
    get intervalCallback() { return intervalCallback; },
    fireTimeout() { timeoutCallback?.(); },
    fireVisibility(value) {
      hidden = value;
      for (const listener of listeners.get("visibilitychange") || []) listener();
    },
    firePageHide() {
      for (const listener of listeners.get("win:pagehide") || []) listener();
    },
    stream: () => currentStream,
    fakeJpeg,
    async settle() {
      for (let i = 0; i < 8; ++i) await Promise.resolve();
    },
  };
}

function hostInfo(h, extra = {}) {
  h.camera.receiveControl({
    type: 3,
    host_info: { supports_camera_mapping: true, supports_web_camera_mapping: true, ...extra },
  });
}

async function testCapabilityAndDefaultOff() {
  const h = createHarness();
  assert.equal(h.camera.status, "off");
  assert.equal(h.camera.supported, false);
  h.camera.connected = true;
  h.camera.toggle();
  await h.settle();
  assert.equal(h.sent.length, 0);
  h.camera.receiveControl({ type: 3, host_info: { supports_camera_mapping: true } });
  assert.equal(h.camera.supported, false, "old hosts without web capability stay unsupported");
  hostInfo(h);
  assert.equal(h.camera.supported, true);
  assert.equal(h.camera.status, "off", "camera sharing stays off until clicked");
  assert.equal(h.sent.length, 0);
}

async function testShareAndChunkProtocol() {
  const h = createHarness();
  h.camera.setConnected(true);
  hostInfo(h);
  h.camera.toggle();
  assert.equal(h.camera.status, "requesting");
  assert.equal(h.sent.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.sent[0])),
    { type: 24, camera: { request_id: 1, state: 1 } });
  h.camera.receiveControl({ type: 25, camera: { request_id: 1, state: 1 } });
  await h.settle();
  assert.equal(h.camera.status, "sharing");
  assert.ok(h.intervalCallback, "capture interval started");
  h.intervalCallback();
  await h.settle();
  assert.ok(h.draws.length >= 2, "initial frame and interval frame drawn");
  assert.deepEqual(h.draws[0].slice(5), [0, 0, 640, 480]);
  const frames = h.sent.filter(action => action.type === 26 &&
    action.camera_frame.frame_id === 1);
  assert.equal(frames.length, 3, "6000-byte JPEG uses three chunks");
  const rebuilt = [];
  let epoch = 1;
  for (const [index, action] of frames.entries()) {
    const chunk = action.camera_frame;
    assert.equal(chunk.request_id, 1);
    assert.equal(chunk.frame_id, 1);
    assert.equal(chunk.chunk_index, index);
    assert.equal(chunk.chunk_count, 3);
    assert.equal(chunk.frame_bytes, 6000);
    const wire = JSON.stringify({ ...action, _input_epoch: epoch, _input_seq: 100 + index });
    assert.ok(wire.length <= 4096, "chunk JSON with input barriers stays under 4096 bytes");
    epoch += 1;
    rebuilt.push(Buffer.from(chunk.data, "base64"));
  }
  assert.deepEqual(Buffer.concat(rebuilt), h.fakeJpeg);
  h.camera.toggle();
  assert.equal(h.camera.status, "off");
  assert.equal(h.sent.at(-1).type, 24);
  assert.equal(h.sent.at(-1).camera.state, 0);
  assert.equal(h.track.stopped, true);
  assert.equal(h.timers.size, 0, "capture timer stopped");
}

async function testBusyUnavailableAndPermissionErrors() {
  {
    const h = createHarness();
    h.camera.setConnected(true);
    hostInfo(h);
    h.camera.toggle();
    h.camera.receiveControl({ type: 25, camera: { request_id: 1, state: 2 } });
    assert.equal(h.camera.status, "error");
    assert.match(h.camera.message, /占用/);
    assert.equal(h.sent.at(-1).camera.state, 0);
  }
  {
    const h = createHarness();
    h.camera.setConnected(true);
    hostInfo(h);
    h.camera.toggle();
    h.camera.receiveControl({ type: 25, camera: { request_id: 1, state: 3 } });
    assert.equal(h.camera.status, "error");
    assert.match(h.camera.message, /不可用/);
  }
  {
    const h = createHarness({ permissionError: "NotAllowedError" });
    h.camera.setConnected(true);
    hostInfo(h);
    h.camera.toggle();
    h.camera.receiveControl({ type: 25, camera: { request_id: 1, state: 1 } });
    await h.settle();
    assert.equal(h.camera.status, "error");
    assert.match(h.camera.message, /权限/);
    assert.equal(h.sent.at(-1).type, 24);
    assert.equal(h.sent.at(-1).camera.state, 0);
  }
}

async function testTimeoutCancelAndLifecycle() {
  {
    const h = createHarness();
    h.camera.setConnected(true);
    hostInfo(h);
    h.camera.toggle();
    assert.equal(h.camera.status, "requesting");
    h.fireTimeout();
    assert.equal(h.camera.status, "error");
    assert.match(h.camera.message, /未响应/);
    assert.equal(h.sent.at(-1).camera.state, 0);
  }
  {
    const h = createHarness();
    h.camera.setConnected(true);
    hostInfo(h);
    h.camera.toggle();
    h.camera.toggle();
    assert.equal(h.camera.status, "off");
    assert.equal(h.sent.at(-1).camera.state, 0);
  }
  {
    const h = createHarness();
    h.camera.setConnected(true);
    hostInfo(h);
    h.camera.toggle();
    h.camera.receiveControl({ type: 25, camera: { request_id: 1, state: 1 } });
    await h.settle();
    assert.equal(h.camera.status, "sharing");
    h.camera.onViewOnlyChanged(true);
    assert.equal(h.camera.status, "off");
    assert.equal(h.track.stopped, true);
    assert.equal(h.sent.at(-1).camera.state, 0);
  }
  {
    const h = createHarness();
    h.camera.setConnected(true);
    hostInfo(h);
    h.camera.toggle();
    h.camera.receiveControl({ type: 25, camera: { request_id: 1, state: 1 } });
    await h.settle();
    h.fireVisibility(true);
    assert.equal(h.camera.status, "off");
    assert.equal(h.track.stopped, true);
    assert.equal(h.sent.at(-1).camera.state, 0);
  }
  {
    const h = createHarness();
    h.camera.setConnected(true);
    hostInfo(h);
    h.camera.toggle();
    h.camera.receiveControl({ type: 25, camera: { request_id: 1, state: 1 } });
    await h.settle();
    h.camera.setConnected(false);
    assert.equal(h.camera.status, "off");
    assert.equal(h.track.stopped, true);
    h.camera.toggle();
    assert.equal(h.sent.filter(a => a.type === 24 && a.camera.state === 1).length, 1,
      "disconnected camera cannot start again");
  }
  {
    const h = createHarness();
    h.camera.setConnected(true);
    hostInfo(h);
    h.camera.toggle();
    h.camera.dispose();
    assert.equal(h.window.CrossDeskCamera, null);
    h.camera.dispose();
  }
}

(async () => {
  await testCapabilityAndDefaultOff();
  await testShareAndChunkProtocol();
  await testBusyUnavailableAndPermissionErrors();
  await testTimeoutCancelAndLifecycle();
  console.log("camera share tests passed");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
