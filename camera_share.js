// Camera sharing for Web controllers: the browser captures the default camera
// as JPEG frames and uploads bounded chunks over the reliable control channel.
(function () {
  "use strict";

  const control = window.CrossDeskControl;
  if (!control) return;

  const CAMERA_REQUEST = 24;
  const CAMERA_STATUS = 25;
  const CAMERA_FRAME = 26;
  const WIDTH = 640;
  const HEIGHT = 480;
  const QUALITY = 0.65;
  const CHUNK_BYTES = 2700;
  const MAX_FRAME_BYTES = 256 * 1024;
  const MAX_CHUNKS = 128;
  const MAX_BUFFERED_BYTES = 512 * 1024;
  const REQUEST_TIMEOUT_MS = 8000;

  function bytesToBase64(bytes) {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  }

  class BrowserCameraShare {
    constructor(peer) {
      this.peer = peer;
      this.supported = false;
      this.connected = false;
      this.status = "off";
      this.message = "";
      this.requestId = 0;
      this.frameId = 0;
      this.stream = null;
      this.video = null;
      this.canvas = null;
      this.context = null;
      this.timer = null;
      this.requestTimer = null;
      this.encoding = false;
      this.disposed = false;
      this.visibilityHandler = () => {
        if (document.hidden && this.isActive()) this.stopShare(true);
      };
      this.pagehideHandler = () => {
        if (this.isActive()) this.stopShare(true);
      };
      document.addEventListener("visibilitychange", this.visibilityHandler);
      window.addEventListener("pagehide", this.pagehideHandler);
      window.CrossDeskCamera = this;
      this.notify();
    }

    isActive() {
      return this.status === "requesting" || this.status === "starting" ||
        this.status === "sharing";
    }

    notify() {
      window.CrossDeskSessionControls?.renderCamera?.();
    }

    receiveControl(message) {
      if (!message || typeof message !== "object") return;
      if (message.type === 3) {
        const info = message.host_info || {};
        const supported = info.supports_camera_mapping === true &&
          info.supports_web_camera_mapping === true;
        if (this.supported !== supported) {
          this.supported = supported;
          if (!supported && this.isActive())
            this.stopShare(false, "被控端不支持摄像头共享");
          this.notify();
        }
        return;
      }
      if (message.type !== CAMERA_STATUS) return;
      const camera = message.camera;
      if (!camera || !Number.isInteger(camera.request_id) || camera.request_id <= 0 ||
          camera.request_id !== this.requestId) return;
      const state = camera.state;
      if (state === 1) {
        if (this.status !== "requesting") return;
        this.clearRequestTimer();
        this.status = "starting";
        this.message = "正在启动摄像头…";
        this.notify();
        void this.startCapture(camera.request_id);
        return;
      }
      if (state === 2) {
        this.failShare("被控端已被其他控制端占用摄像头");
        return;
      }
      if (state === 3) {
        this.failShare("被控端虚拟摄像头不可用，请确认被控端为 Windows 11 且已注册组件");
        return;
      }
      if (state === 0) {
        if (this.status === "requesting" || this.status === "starting" ||
            this.status === "sharing") {
          this.stopShare(false, "被控端已停止摄像头共享");
        }
      }
    }

    setConnected(connected) {
      this.connected = Boolean(connected);
      if (!this.connected && (this.isActive() || this.status === "error")) {
        this.stopShare(false);
      } else {
        this.notify();
      }
    }

    onViewOnlyChanged(viewOnly) {
      if (viewOnly && this.isActive()) {
        this.stopShare(true);
      } else {
        this.notify();
      }
    }

    toggle() {
      if (!this.supported || control.viewOnly || !this.connected) return;
      if (this.status === "sharing" || this.status === "starting") {
        this.stopShare(true);
        return;
      }
      if (this.status === "requesting") {
        const request = this.requestId;
        this.clearRequestTimer();
        this.stopCapture();
        this.requestId = 0;
        this.status = "off";
        this.message = "";
        if (request && control.isChannelOpen()) {
          try {
            control.send({ type: CAMERA_REQUEST, camera: { request_id: request, state: 0 } });
          } catch (_) { /* The connection is going away. */ }
        }
        this.notify();
        return;
      }
      if (!control.isChannelOpen()) {
        this.status = "error";
        this.message = "正在等待控制通道连接，请稍后重试";
        this.notify();
        return;
      }
      const request = this.nextRequestId();
      this.requestId = request;
      this.frameId = 0;
      this.status = "requesting";
      this.message = "正在等待被控端准备虚拟摄像头…";
      const sent = control.send({ type: CAMERA_REQUEST, camera: { request_id: request, state: 1 } });
      if (!sent) {
        this.status = "error";
        this.requestId = 0;
        this.message = "发送摄像头请求失败，请重试";
        this.notify();
        return;
      }
      this.requestTimer = setTimeout(() => {
        if (this.requestId !== request || this.status !== "requesting") return;
        this.stopShare(true, "被控端未响应摄像头请求，请稍后重试");
      }, REQUEST_TIMEOUT_MS);
      this.notify();
    }

    nextRequestId() {
      this.lastRequestId = (this.lastRequestId || 0) + 1;
      if (this.lastRequestId > 0xffffffff) this.lastRequestId = 1;
      return this.lastRequestId;
    }

    async startCapture(requestId) {
      if (!navigator.mediaDevices?.getUserMedia) {
        this.stopShare(true, "当前浏览器不支持摄像头采集（需要通过 HTTPS 或 localhost 访问）");
        return;
      }
      let stream = null;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { width: { ideal: WIDTH }, height: { ideal: HEIGHT }, frameRate: { ideal: 15, max: 20 } },
        });
      } catch (error) {
        if (this.requestId !== requestId || this.disposed) return;
        this.stopShare(true, this.cameraErrorMessage(error));
        return;
      }
      const cleanupStream = (value) => {
        try { value?.getTracks?.().forEach(track => track.stop()); } catch (_) {}
      };
      if (this.disposed || this.requestId !== requestId || this.status !== "starting") {
        cleanupStream(stream);
        return;
      }
      const track = stream?.getVideoTracks?.()[0];
      if (!track) {
        cleanupStream(stream);
        this.stopShare(true, "未找到可用的摄像头");
        return;
      }
      const video = document.createElement("video");
      video.muted = true;
      video.autoplay = true;
      video.playsInline = true;
      video.srcObject = stream;
      try {
        await video.play();
      } catch (error) {
        cleanupStream(stream);
        if (this.requestId === requestId && !this.disposed)
          this.stopShare(true, "无法启动摄像头画面");
        return;
      }
      if (this.disposed || this.requestId !== requestId || this.status !== "starting") {
        cleanupStream(stream);
        return;
      }
      const canvas = document.createElement("canvas");
      canvas.width = WIDTH;
      canvas.height = HEIGHT;
      const context = canvas.getContext("2d", { alpha: false });
      if (!context) {
        cleanupStream(stream);
        this.stopShare(true, "无法创建摄像头画面");
        return;
      }
      this.stream = stream;
      this.video = video;
      this.canvas = canvas;
      this.context = context;
      this.status = "sharing";
      this.message = "";
      this.encoding = false;
      track.onended = () => {
        if (!this.disposed && this.requestId === requestId && this.status === "sharing")
          this.stopShare(true, "摄像头已断开");
      };
      this.timer = setInterval(() => this.captureFrame(requestId), 66);
      this.notify();
      this.captureFrame(requestId);
    }

    cameraErrorMessage(error) {
      const name = error?.name || "";
      if (name === "NotAllowedError" || name === "SecurityError")
        return "未获得摄像头权限，请在浏览器中允许访问摄像头";
      if (name === "NotFoundError" || name === "DevicesNotFoundError")
        return "未找到可用的摄像头";
      if (name === "NotReadableError" || name === "TrackStartError")
        return "无法访问摄像头，可能被其他应用占用";
      if (name === "OverconstrainedError")
        return "摄像头不支持所需分辨率";
      return "无法启动摄像头，请检查设备与权限";
    }

    captureFrame(requestId) {
      if (this.status !== "sharing" || this.requestId !== requestId || this.encoding) return;
      const video = this.video;
      const canvas = this.canvas;
      const context = this.context;
      const channel = control.dataChannel;
      if (!video || !canvas || !context || !channel ||
          channel.readyState !== "open" || video.readyState < 2 ||
          !video.videoWidth || !video.videoHeight) return;
      if (channel.bufferedAmount > MAX_BUFFERED_BYTES) return;
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      let sw = vw;
      let sh = vh;
      if (vw * 3 > vh * 4) sw = Math.floor(vh * 4 / 3);
      else if (vw * 3 < vh * 4) sh = Math.floor(vw * 3 / 4);
      const sx = (vw - sw) / 2;
      const sy = (vh - sh) / 2;
      try {
        context.drawImage(video, sx, sy, sw, sh, 0, 0, WIDTH, HEIGHT);
      } catch (_) {
        return;
      }
      this.encoding = true;
      canvas.toBlob((blob) => { void this.sendFrame(blob, requestId); }, "image/jpeg", QUALITY);
    }

    async sendFrame(blob, requestId) {
      try {
        if (this.disposed || this.requestId !== requestId || this.status !== "sharing") return;
        if (!blob || !blob.size || blob.size > MAX_FRAME_BYTES) return;
        const channel = control.dataChannel;
        if (!channel || channel.readyState !== "open") return;
        const buffer = await blob.arrayBuffer();
        if (!buffer || !buffer.byteLength) return;
        if (this.disposed || this.requestId !== requestId || this.status !== "sharing") return;
        const bytes = new Uint8Array(buffer);
        const chunkCount = Math.ceil(bytes.length / CHUNK_BYTES);
        if (chunkCount <= 0 || chunkCount > MAX_CHUNKS) return;
        this.frameId = this.frameId >= 0xffffffff ? 1 : this.frameId + 1;
        const frameId = this.frameId;
        for (let index = 0; index < chunkCount; ++index) {
          if (this.disposed || this.requestId !== requestId || this.status !== "sharing") return;
          if (!control.isChannelOpen() || control.dataChannel?.readyState !== "open") return;
          const start = index * CHUNK_BYTES;
          const chunk = bytes.subarray(start, Math.min(bytes.length, start + CHUNK_BYTES));
          const ok = control.send({
            type: CAMERA_FRAME,
            camera_frame: {
              request_id: requestId,
              frame_id: frameId,
              chunk_index: index,
              chunk_count: chunkCount,
              frame_bytes: bytes.length,
              data: bytesToBase64(chunk),
            },
          });
          if (!ok) {
            this.stopShare(true, "控制通道已断开，已停止摄像头共享");
            return;
          }
        }
      } finally {
        this.encoding = false;
      }
    }

    failShare(message) {
      const request = this.requestId;
      this.clearTimers();
      this.stopCapture();
      this.requestId = 0;
      if (request && control.isChannelOpen()) {
        try {
          control.send({ type: CAMERA_REQUEST, camera: { request_id: request, state: 0 } });
        } catch (_) {}
      }
      this.status = "error";
      this.message = message;
      this.notify();
    }

    clearRequestTimer() {
      if (this.requestTimer !== null) clearTimeout(this.requestTimer);
      this.requestTimer = null;
    }

    clearTimers() {
      this.clearRequestTimer();
      if (this.timer !== null) clearInterval(this.timer);
      this.timer = null;
      this.encoding = false;
    }

    stopCapture() {
      if (this.timer !== null) clearInterval(this.timer);
      this.timer = null;
      this.encoding = false;
      if (this.stream) {
        try {
          this.stream.getTracks().forEach(track => {
            track.onended = null;
            track.stop();
          });
        } catch (_) {}
      }
      this.stream = null;
      if (this.video) {
        try {
          this.video.pause();
          this.video.srcObject = null;
        } catch (_) {}
      }
      this.video = null;
      this.canvas = null;
      this.context = null;
    }

    stopShare(notifyRemote = true, errorMessage = "") {
      const request = this.requestId;
      const wasActive = this.isActive();
      this.clearTimers();
      this.stopCapture();
      this.requestId = 0;
      this.status = "off";
      this.message = "";
      if (notifyRemote && request && wasActive && control.isChannelOpen()) {
        try {
          control.send({ type: CAMERA_REQUEST, camera: { request_id: request, state: 0 } });
        } catch (_) {}
      }
      if (errorMessage) {
        this.status = "error";
        this.message = errorMessage;
      }
      this.notify();
    }

    dispose() {
      if (this.disposed) return;
      const request = this.requestId;
      const wasActive = this.isActive();
      if (request && wasActive && control.isChannelOpen()) {
        try {
          control.send({ type: CAMERA_REQUEST, camera: { request_id: request, state: 0 } });
        } catch (_) {}
      }
      this.disposed = true;
      this.clearTimers();
      this.stopCapture();
      this.requestId = 0;
      this.status = "off";
      this.message = "";
      document.removeEventListener("visibilitychange", this.visibilityHandler);
      window.removeEventListener("pagehide", this.pagehideHandler);
      if (window.CrossDeskCamera === this) window.CrossDeskCamera = null;
      this.notify();
    }
  }

  window.CrossDeskCameraShare = BrowserCameraShare;
})();
