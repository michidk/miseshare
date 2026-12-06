import { buildChatEmoteRenderer, buildRoomNotificationController } from './chat-ui/index.js';
import { P2pDrop, type DropTransferUpdate } from './drop/index.js';
import {
  createTextPresentation,
  NATIVE_VIDEO_CODEC_ID,
  TEXT_CODEC_ID,
  TextStreamReceiver,
  type NativeVideoSettings,
} from './media/index.js';
import {
  parseHostRoomMessage,
  parseViewerRoomMessage,
  formatParticipantLabel,
  guestIdentity,
  guestIdentityCount,
  guestIdentityWithName,
  RoomSession,
  type ActivityKind,
  type ChatActivity,
  type ChatEntry,
  type ChatMessage,
  type ParticipantInfo,
  type PresenterInfo,
  type RoomStreamSettings,
} from './room/index.js';
import { RtcMesh, type RtcChannel, type RtcPeerChannels } from './rtc/index.js';
import { createRoom, joinRoom as joinSignalingRoom, RestSignalingSession, SignalingError } from './signaling/index.js';

type AppElement = HTMLElement & {
  disabled: boolean;
  select(): void;
  value: string;
};
type ToastTone = 'default' | 'error';
type PresetName = keyof typeof qualityPresets;
type QualityName = PresetName | 'custom';

interface LocalPresentation {
  readonly stream: MediaStream;
  readonly videoTrack: MediaStreamTrack | undefined;
  readonly codec: RoomStreamSettings['codec'];
  start(): Promise<void>;
  updateSettings(settings: RoomStreamSettings): void;
  connect(participantId: string, channel: RtcChannel): void;
  disconnect(participantId: string): void;
  audioTracks(): MediaStreamTrack[];
  setAudioEnabled(enabled: boolean): void;
  stop(stopTracks?: boolean): void;
}

interface LocalAudioMix {
  context: AudioContext;
  destination: MediaStreamAudioDestinationNode;
  sources: MediaStreamAudioSourceNode[];
  track: MediaStreamTrack;
}

interface ViewerEntry {
  control: RtcChannel;
  name: string;
  lastMessageAt: number;
}

type ConnectivityQuality = 'good' | 'fair' | 'poor';

interface ConnectivityResult {
  status: 'testing' | 'complete' | 'error';
  quality?: ConnectivityQuality;
  pingMs?: number;
  downloadBps?: number;
  uploadBps?: number;
  packetLossPercent?: number;
  route?: 'direct' | 'relay' | 'unknown';
  error?: string;
}

interface PendingConnectivityPing {
  peerId: string;
  startedAt: number;
  resolve: (milliseconds: number) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingConnectivityTransfer {
  peerId: string;
  startedAt?: number;
  bytes: number;
  chunks: number;
  resolve: (bitsPerSecond: number) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface IncomingConnectivityTransfer {
  peerId: string;
  startedAt?: number;
  bytes: number;
  chunks: number;
  timer: ReturnType<typeof setTimeout>;
}

type DropTransferView = DropTransferUpdate & { downloadUrl?: string };

const $ = <ElementType extends Element = AppElement>(selector: string) => {
  const element = document.querySelector<ElementType>(selector);
  if (!element) throw new Error(`Missing required element: ${selector}`);
  return element;
};

const landing = $('#landing');
const room = $('#room');
const streamGrid = $('#stream-grid');
const streamsEmpty = $('#streams-empty');
const qualityMenu = $('#quality-menu');
let qualityMenuAnchor: HTMLElement | null = null;
const toast = $('#toast');
const roomStatus = $('#room-status');
const joinPasswordDialog = $<HTMLDialogElement>('#join-password-dialog');
const joinPasswordInput = $<HTMLInputElement>('#join-password');
const joinPasswordError = $('#join-password-error');
const appBasePath = import.meta.env.BASE_URL.replace(/\/$/, '');
const streamTestMode = new URLSearchParams(location.search).has('test');
const chatEmoteRenderer = buildChatEmoteRenderer(appPath('emotes'));
const roomNotifications = buildRoomNotificationController($('#notification-toaster'));

const qualityPresets = {
  text: {
    codec: TEXT_CODEC_ID,
    frameRate: 6,
    compressionLevel: 6,
    tileSize: 128,
    label: 'Native resolution · 6 fps · lossless',
    buttonLabel: 'Text',
  },
  '720p': {
    codec: NATIVE_VIDEO_CODEC_ID,
    frameRate: 30,
    width: 1280,
    height: 720,
    bitrate: 2_500_000,
    compression: 'balanced',
    label: '720p · 30 fps · balanced compression',
    buttonLabel: '720p',
  },
  '720p60': {
    codec: NATIVE_VIDEO_CODEC_ID,
    frameRate: 60,
    width: 1280,
    height: 720,
    bitrate: 4_000_000,
    compression: 'balanced',
    label: '720p · 60 fps · balanced compression',
    buttonLabel: '720p 60 FPS',
  },
  '1080p': {
    codec: NATIVE_VIDEO_CODEC_ID,
    frameRate: 30,
    width: 1920,
    height: 1080,
    bitrate: 5_000_000,
    compression: 'balanced',
    label: '1080p · 30 fps · balanced compression',
    buttonLabel: '1080p',
  },
  '1080p60': {
    codec: NATIVE_VIDEO_CODEC_ID,
    frameRate: 60,
    width: 1920,
    height: 1080,
    bitrate: 8_000_000,
    compression: 'balanced',
    label: '1080p · 60 fps · balanced compression',
    buttonLabel: '1080p 60 FPS',
  },
} satisfies Record<string, RoomStreamSettings>;

let mesh: RtcMesh | undefined;
let signaling: RestSignalingSession | undefined;
const session = new RoomSession();
let viewerControl: RtcChannel | undefined;
let localPresentation: LocalPresentation | undefined;
let syntheticStreamTimer: number | undefined;
let shareAudioEnabled = false;
let audioCapturePending = false;
let additionalAudioCapture: MediaStream | undefined;
let microphoneCapturePending = false;
let localMicrophoneCapture: MediaStream | undefined;
let localAudioMix: LocalAudioMix | undefined;
let currentStreamSettings: RoomStreamSettings = { ...qualityPresets['720p'] };
let rtcConfig: RTCConfiguration = {
  iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }],
};
let chatAudioContext: AudioContext | undefined;
let chatSoundsEnabled = readChatSoundsEnabled();
let chatCollapsed = readChatCollapsed();
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let resolvePasswordPrompt: ((password: string | null) => void) | undefined;

const hostConnections = new Map<string, ViewerEntry>();
const presenters = new Map<string, PresenterInfo>();
const peerChannels = new Map<string, RtcPeerChannels>();
const incomingTextReceivers = new Map<string, TextStreamReceiver>();
const remoteVideoStreams = new Map<string, MediaStream>();
const remoteAudioElements = new Map<string, HTMLAudioElement>();
const mutedPresenters = new Set<string>();
const participantIds = new Set<string>();
const participantNames = new Map<string, string>();
const chatHistory: ChatEntry[] = [];
const connectivityResults = new Map<string, ConnectivityResult>();
const observedConnectionRoutes = new Map<string, 'direct' | 'relay' | 'unknown'>();
const pendingConnectivityPings = new Map<string, PendingConnectivityPing>();
const pendingConnectivityDownloads = new Map<string, PendingConnectivityTransfer>();
const pendingConnectivityUploads = new Map<string, PendingConnectivityTransfer>();
const incomingConnectivityUploads = new Map<string, IncomingConnectivityTransfer>();
const connectivityDownloadResponseAt = new Map<string, number>();
const dropTransfers = new Map<string, DropTransferView>();
const drop = new P2pDrop({ update: handleDropUpdate });
const CONNECTIVITY_PROBE_BYTES = 512 * 1024;
const CONNECTIVITY_CHUNK_BYTES = 32 * 1024;
const CONNECTIVITY_CHUNKS = CONNECTIVITY_PROBE_BYTES / CONNECTIVITY_CHUNK_BYTES;
const CONNECTIVITY_BUFFER_LIMIT = 128 * 1024;
const connectivityProbeChunk = crypto.getRandomValues(new Uint8Array(CONNECTIVITY_CHUNK_BYTES));
let connectivityRun = 0;
let connectivityTesting = false;

const configReady = loadClientConfiguration().catch(() => {});

void chatEmoteRenderer.load()
  .then(rerenderChatEmotes)
  .catch(() => {});

function appPath(pathname = ''): string {
  const suffix = pathname.replace(/^\/+/, '');
  return `${appBasePath}/${suffix}`;
}

async function loadClientConfiguration(): Promise<RTCConfiguration> {
  const response = await fetch(appPath('config'), { cache: 'no-store' });
  if (!response.ok) throw new Error('Could not load the connection configuration.');
  const config = await response.json() as { iceServers?: RTCIceServer[] };
  if (!Array.isArray(config.iceServers)) throw new Error('The connection configuration is invalid.');
  rtcConfig = { iceServers: config.iceServers };
  return rtcConfig;
}

function setScreen(screen: 'landing' | 'room') {
  landing.hidden = screen !== 'landing';
  room.hidden = screen !== 'room';
  document.body.dataset.screen = screen;
}

function showToast(message: string, tone: ToastTone = 'default') {
  toast.textContent = message;
  toast.dataset.tone = tone;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 3200);
}

function normalizeRoomCode(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/\s+/g, '');
  return normalized.match(/(?:room\/)?([a-z0-9-]{6,32})\/?$/)?.[1] || '';
}

async function captureDisplay() {
  if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('Screen sharing is not supported in this browser.');
  const video = currentStreamSettings.codec === NATIVE_VIDEO_CODEC_ID
    ? {
        width: { ideal: currentStreamSettings.width, max: currentStreamSettings.width },
        height: { ideal: currentStreamSettings.height, max: currentStreamSettings.height },
        frameRate: { ideal: currentStreamSettings.frameRate, max: currentStreamSettings.frameRate },
      }
    : { frameRate: { ideal: currentStreamSettings.frameRate, max: 12 } };
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video,
    audio: shareAudioEnabled,
  });
  const videoTrack = stream.getVideoTracks()[0];
  videoTrack.contentHint = currentStreamSettings.codec === TEXT_CODEC_ID || currentStreamSettings.frameRate < 60 ? 'detail' : 'motion';
  videoTrack.onended = () => stopLocalPresentation();
  if (shareAudioEnabled && stream.getAudioTracks().length === 0) {
    showToast('Audio was not available for the selected screen.', 'error');
  }
  return stream;
}

function createLocalPresentation(stream: MediaStream, settings: RoomStreamSettings): LocalPresentation {
  if (settings.codec === TEXT_CODEC_ID) {
    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) videoTrack.contentHint = 'detail';
    const text = createTextPresentation(stream, settings);
    return {
      stream,
      videoTrack: text.videoTrack,
      codec: TEXT_CODEC_ID,
      start: async () => {
        // A track captured for a video preset keeps its width/height cap; replacing the constraint set lifts it.
        await videoTrack?.applyConstraints({ frameRate: { ideal: settings.frameRate, max: 12 } }).catch(() => {});
        await text.start();
      },
      updateSettings: (next) => { if (next.codec === TEXT_CODEC_ID) text.updateSettings(next); },
      connect: (participantId, channel) => text.connect(participantId, channel),
      disconnect: (participantId) => text.disconnect(participantId),
      audioTracks: () => text.audioTracks(),
      setAudioEnabled: (enabled) => text.setAudioEnabled(enabled),
      stop: (stopTracks) => text.stop(stopTracks),
    };
  }
  let stopped = false;
  return {
    stream,
    videoTrack: stream.getVideoTracks()[0],
    codec: NATIVE_VIDEO_CODEC_ID,
    start: async () => applyVideoConstraints(stream.getVideoTracks()[0], settings),
    updateSettings: (next) => {
      if (!stopped && next.codec === NATIVE_VIDEO_CODEC_ID) void applyVideoConstraints(stream.getVideoTracks()[0], next);
    },
    connect: () => {},
    disconnect: () => {},
    audioTracks: () => stream.getAudioTracks().filter((track) => track.readyState === 'live'),
    setAudioEnabled: (enabled) => {
      for (const track of stream.getAudioTracks()) track.enabled = enabled;
    },
    stop: (stopTracks = true) => {
      stopped = true;
      if (stopTracks) stopMediaStream(stream);
    },
  };
}

async function applyVideoConstraints(track: MediaStreamTrack | undefined, settings: NativeVideoSettings) {
  if (!track) return;
  track.contentHint = settings.frameRate >= 60 ? 'motion' : 'detail';
  try {
    await track.applyConstraints({
      width: { ideal: settings.width, max: settings.width },
      height: { ideal: settings.height, max: settings.height },
      frameRate: { ideal: settings.frameRate, max: settings.frameRate },
    });
  } catch {}
}

async function syncNativeVideoTrack() {
  if (!mesh || !localPresentation) return;
  if (currentStreamSettings.codec === NATIVE_VIDEO_CODEC_ID) {
    await mesh.setVideoTrack(localPresentation.videoTrack ?? null, currentStreamSettings.bitrate);
  } else {
    await mesh.setVideoTrack(null);
  }
}

async function startRoom() {
  const button = $('#share-button');
  button.disabled = true;
  button.classList.add('loading');
  try {
    await configReady;
    signaling = await createRoom(appPath('api'), {
      password: optionalInputValue('#room-password'),
    });
    session.startHosting(signaling.roomId, signaling.participantId);
    syncSignalingParticipants(signaling);
    history.replaceState({}, '', appPath(`room/${session.roomId}`));
    prepareRoomShell();

    startNativeMesh(signaling);
    session.markLive();
    setChatEnabled(true);
    announceSystem('Host', 'joined the room.', 'joined');
    updateRoomUI();
  } catch (error: unknown) {
    disposeLocalPresentation();
    disposeConnections();
    session.reset();
    setScreen('landing');
    history.replaceState({}, '', appPath());
    showToast(errorMessage(error, 'Could not start the room.'), 'error');
  } finally {
    button.disabled = false;
    button.classList.remove('loading');
  }
}

async function joinRoom(id: string, password = '') {
  session.startJoining(id);
  prepareRoomShell();
  await configReady;
  try {
    signaling = await joinSignalingRoom(appPath('api'), id, { password });
    session.setLocalPeer(signaling.participantId, signaling.hostId);
    syncSignalingParticipants(signaling);
    startNativeMesh(signaling);
    for (const participant of signaling.participants) mesh?.connect(participant.id);
  } catch (error: unknown) {
    if (error instanceof SignalingError && ['password-required', 'invalid-password'].includes(error.code)) {
      const entered = await requestRoomPassword(id, error.code === 'invalid-password');
      if (entered !== null) return joinRoom(id, entered);
      cancelPendingJoin(id);
      return;
    }
    endViewer(errorMessage(error, 'Could not connect to this room.'));
  }
}

function requestRoomPassword(roomId: string, invalid: boolean) {
  $('#join-password-room').textContent = roomId;
  joinPasswordInput.value = '';
  joinPasswordInput.type = 'password';
  $('#join-password-visibility').setAttribute('aria-pressed', 'false');
  $('#join-password-visibility').setAttribute('aria-label', 'Show password');
  const visibilityLabel = $('#join-password-visibility span');
  visibilityLabel.textContent = 'Show';
  joinPasswordError.textContent = invalid ? 'That password did not work. Try again.' : '';
  joinPasswordError.hidden = !invalid;
  joinPasswordDialog.showModal();
  queueMicrotask(() => joinPasswordInput.focus());
  return new Promise<string | null>((resolve) => { resolvePasswordPrompt = resolve; });
}

function finishPasswordPrompt(password: string | null) {
  const resolve = resolvePasswordPrompt;
  resolvePasswordPrompt = undefined;
  if (joinPasswordDialog.open) joinPasswordDialog.close();
  resolve?.(password);
}

function cancelPendingJoin(roomId: string) {
  disposeConnections();
  session.reset();
  setScreen('landing');
  $('#room-code').value = roomId;
  history.replaceState({}, '', appPath());
}

function prepareRoomShell() {
  toggleConnectivityPanel(false);
  connectivityResults.clear();
  $('#room-code-display').textContent = session.roomId;
  $('#room-title').textContent = `Room ${session.roomId}`;
  $('#leave-room-button span').textContent = session.isHost ? 'Close room' : 'Leave room';
  setScreen('room');
  syncRoomStatus();
  updateParticipantCount(session.isHost ? 1 : 0);
  updateRoomUI();
}

function startNativeMesh(roomSignaling: RestSignalingSession) {
  mesh = new RtcMesh(roomSignaling.participantId, rtcConfig, (signal) => roomSignaling.send(signal), {
    peerAvailable: routePeer,
    peerClosed: handlePeerClosed,
    mediaTrack: receiveMediaTrack,
    refreshConfiguration: loadClientConfiguration,
    connectionState: observeConnectionState,
    error: (_, error) => showToast(error.message || 'A peer connection failed.', 'error'),
  });
  roomSignaling.onSignal((signal) => mesh?.handleSignal(signal));
  roomSignaling.onUnavailable(() => {
    if (!session.isHost) endViewer('The room is no longer available.');
    else showToast('The room service connection expired.', 'error');
  });
  roomSignaling.start();
}

function observeConnectionState(
  peerId: string,
  state: RTCPeerConnectionState | 'recovering',
) {
  const activeSignaling = signaling;
  void activeSignaling?.telemetry({ type: 'connection-state', peerId, state }).catch(() => {});
  if (state !== 'connected' || !activeSignaling) return;
  window.setTimeout(() => {
    if (signaling === activeSignaling) void observeConnectionRoute(activeSignaling, peerId);
  }, 1_000);
}

async function observeConnectionRoute(roomSignaling: RestSignalingSession, peerId: string) {
  const stats = await mesh?.connectionStats(peerId).catch(() => undefined);
  if (!stats || observedConnectionRoutes.get(peerId) === stats.route) return;
  observedConnectionRoutes.set(peerId, stats.route);
  await roomSignaling
    .telemetry({ type: 'connection-route', peerId, route: stats.route })
    .catch(() => {});
}

function routePeer(peerConnection: RtcPeerChannels) {
  peerChannels.set(peerConnection.peerId, peerConnection);
  drop.registerPeer(peerConnection.peerId, peerConnection.drop);
  peerConnection.drop.on('open', updateDropAvailability);
  peerConnection.drop.on('close', updateDropAvailability);
  updateDropAvailability();
  peerConnection.diagnostics.on('message', (value) => handleConnectivityMessage(peerConnection, value));
  peerConnection.diagnostics.on('close', () => cancelPeerConnectivity(peerConnection.peerId, 'The peer disconnected during the check.'));
  peerConnection.diagnostics.on('error', () => cancelPeerConnectivity(peerConnection.peerId, 'The connection check failed.'));
  if (session.isHost) {
    if (peerConnection.control.open) acceptViewer(peerConnection);
    else peerConnection.control.on('open', () => acceptViewer(peerConnection));
    return;
  }
  if (peerConnection.peerId === session.hostId) {
    viewerControl = peerConnection.control;
    viewerControl.on('message', handleRoomMessage);
    viewerControl.on('close', () => endViewer('The room is no longer available.'));
  }
  if (localPresentation) connectLocalStreamTo(peerConnection.peerId);
  attachIncomingTextStream(peerConnection.peerId);
}

function acceptViewer(peerConnection: RtcPeerChannels) {
  const viewerId = peerConnection.peerId;
  const connection = peerConnection.control;
  if (hostConnections.has(viewerId)) {
    return;
  }
  const identity = uniqueGuestIdentity(viewerId);
  hostConnections.set(viewerId, { control: connection, name: identity.name, lastMessageAt: 0 });
  participantIds.add(viewerId);
  participantNames.set(viewerId, identity.name);
  renderParticipantPresence();
  const viewer = hostConnections.get(viewerId);
  if (!viewer) return;
  connection.send({ type: 'accepted', name: viewer.name, hostId: session.hostId });
  connection.send({ type: 'chat-history', messages: chatHistory });
  connection.send({ type: 'room-state', presenters: [...presenters.values()], participants: roomParticipants() });
  announceSystem(viewer.name, 'joined the room.', 'joined');
  broadcastParticipantCount();
  for (const presenter of presenters.values()) {
    if (presenter.id === session.hostId) connectLocalStreamTo(viewerId);
    else hostConnections.get(presenter.id)?.control.send({ type: 'participant-joined', participant: participantInfo(viewerId, viewer.name) });
  }
  for (const [participantId, participant] of hostConnections) {
    if (participantId !== viewerId && participant.control.open) {
      participant.control.send({ type: 'participant-joined', participant: participantInfo(viewerId, viewer.name) });
    }
  }
  connection.on('message', (value) => handleViewerData(viewerId, value));
  connection.on('close', () => removeViewer(viewerId, connection));
  connection.on('error', () => removeViewer(viewerId, connection));
}

function handleRoomMessage(value: unknown) {
  const message = parseHostRoomMessage(value, session.hostId);
  if (!message) return;
  switch (message.type) {
    case 'room-full':
      endViewer('The service has reached its participant capacity.');
      break;
    case 'room-closed':
      endViewer('The room was closed by its host.');
      break;
    case 'kicked':
      endViewer('The host removed you from the room.');
      break;
    case 'accepted':
      session.markLive({ viewerName: message.name, hostId: message.hostId });
      setChatEnabled(true);
      updateRoomUI();
      break;
    case 'chat-history':
      loadChatHistory(message.messages);
      break;
    case 'chat':
      appendChatEntry(message);
      break;
    case 'chat-activity':
      appendChatEntry(message);
      break;
    case 'participant-count':
      updateParticipantCount(message.participantCount);
      break;
    case 'room-state':
      participantIds.clear();
      participantNames.clear();
      for (const participant of message.participants) rememberParticipant(participant);
      renderParticipantPresence();
      for (const presenter of message.presenters) upsertPresenter(presenter);
      break;
    case 'stream-started':
      upsertPresenter(message.presenter);
      break;
    case 'stream-stopped':
      if (message.presenterId) removePresenter(message.presenterId);
      break;
    case 'stream-settings':
    case 'stream-audio':
      upsertPresenter(message.presenter);
      break;
    case 'share-approved':
      session.finishPresentation();
      connectLocalStreamToParticipants(message.participants);
      updateRoomUI();
      break;
    case 'participant-joined':
      rememberParticipant(message.participant);
      renderParticipantPresence();
      if (localPresentation) connectLocalStreamTo(message.participant.id);
      break;
    case 'participant-left':
      participantIds.delete(message.peerId);
      participantNames.delete(message.peerId);
      renderParticipantPresence();
      disconnectLocalStreamFrom(message.peerId);
      if (presenters.has(message.peerId)) removePresenter(message.peerId);
      mesh?.closePeer(message.peerId);
      break;
  }
}

function handleViewerData(viewerId: string, value: unknown) {
  const message = parseViewerRoomMessage(value);
  if (!message) return;
  const viewer = hostConnections.get(viewerId);
  if (!viewer) return;

  if (message.type === 'stream-started') {
    const previous = presenters.get(viewerId);
    const settings = message.streamSettings || qualityPresets['720p'];
    const presenter: PresenterInfo = {
      id: viewerId,
      name: viewer.name,
      isHost: false,
      kind: message.kind,
      audioEnabled: message.audioEnabled,
      settings,
    };
    upsertPresenter(presenter);
    broadcast({ type: 'stream-started', presenter });
    const transition = previous?.kind === 'screen' && presenter.kind === 'voice'
      ? 'stopped sharing their screen; microphone remains on.'
      : previous?.kind === 'voice' && presenter.kind === 'screen'
        ? 'started sharing a screen while transmitting voice.'
        : presenter.kind === 'voice' ? 'started transmitting voice.' : 'started sharing.';
    announceSystem(viewer.name, transition, presenter.kind === 'voice' ? 'audio' : 'stream-started');
    if (presenter.kind === 'screen') {
      const participants = [signaling?.participantId, ...hostConnections.keys()].filter((id): id is string => Boolean(id && id !== viewerId));
      viewer.control.send({ type: 'share-approved', participants });
    }
    return;
  }
  if (message.type === 'stop-presenting') {
    const presenter = presenters.get(viewerId);
    if (!presenter) return;
    removePresenter(viewerId);
    broadcast({ type: 'stream-stopped', presenterId: viewerId });
    announceSystem(viewer.name, presenter.kind === 'voice' ? 'stopped transmitting voice.' : 'stopped sharing.', 'stream-stopped');
    return;
  }
  if (message.type === 'settings-changed') {
    const settings = message.streamSettings;
    const presenter = presenters.get(viewerId);
    if (!presenter) return;
    const updated = { ...presenter, settings };
    upsertPresenter(updated);
    broadcast({ type: 'stream-settings', presenter: updated });
    announceSystem(viewer.name, `changed stream settings to ${settings.buttonLabel} (${settings.label}).`, 'settings');
    return;
  }
  if (message.type === 'audio-changed') {
    const presenter = presenters.get(viewerId);
    if (!presenter) return;
    const updated = { ...presenter, audioEnabled: message.audioEnabled };
    upsertPresenter(updated);
    broadcast({ type: 'stream-audio', presenter: updated });
    announceSystem(viewer.name, message.audioEnabled ? 'resumed stream audio.' : 'stopped sending stream audio.', 'audio');
    return;
  }
  if (message.type === 'settings-selected') {
    const settings = message.streamSettings;
    announceSystem(viewer.name, `selected ${settings.buttonLabel} (${settings.label}) for their next stream.`, 'settings');
    return;
  }
  if (message.type !== 'chat') return;
  const text = message.text.trim();
  const now = Date.now();
  if (!text || now - viewer.lastMessageAt < 300) return;
  viewer.lastMessageAt = now;
  const chatMessage = makeChatMessage({ sender: 'viewer', senderId: viewerId, author: viewer.name, text });
  rememberChatEntry(chatMessage);
  appendChatEntry(chatMessage);
  broadcast(chatMessage);
}

async function startRoomPresentation() {
  if (localPresentation || session.ended || !signaling?.participantId || !session.beginPresentation()) return;
  updateRoomUI();
  setShareAudioControlsDisabled(true);
  try {
    const stream = await captureDisplay();
    await beginLocalPresentation(stream);
  } catch (error: unknown) {
    session.finishPresentation();
    disposeLocalPresentation();
    updateRoomUI();
    if (errorName(error) !== 'NotAllowedError') showToast(errorMessage(error, 'Could not share this screen.'), 'error');
  }
}

async function startSyntheticPresentation() {
  if (!streamTestMode || localPresentation || session.ended || !signaling?.participantId || !session.beginPresentation()) return;
  updateRoomUI();
  setShareAudioControlsDisabled(true);
  const canvas = document.createElement('canvas');
  canvas.width = 1280;
  canvas.height = 720;
  const context = canvas.getContext('2d');
  if (!context) {
    session.finishPresentation();
    setShareAudioControlsDisabled(false);
    updateRoomUI();
    showToast('Synthetic stream rendering is unavailable.', 'error');
    return;
  }
  let frame = 0;
  const draw = () => {
    const hue = frame++ % 360;
    context.fillStyle = `hsl(${hue} 72% 48%)`;
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = 'rgba(0, 0, 0, .28)';
    context.fillRect(80, 245, 1120, 230);
    context.fillStyle = 'white';
    context.textAlign = 'center';
    context.font = '700 72px sans-serif';
    context.fillText('miseshare test stream', 640, 350);
    context.font = '36px monospace';
    context.fillText(`frame ${String(frame).padStart(6, '0')}`, 640, 420);
  };
  draw();
  syntheticStreamTimer = window.setInterval(draw, 50);
  try {
    await beginLocalPresentation(canvas.captureStream(20));
  } catch (error) {
    session.finishPresentation();
    disposeLocalPresentation();
    updateRoomUI();
    showToast(errorMessage(error, 'Could not start the synthetic stream.'), 'error');
  }
}

async function beginLocalPresentation(stream: MediaStream) {
  if (!signaling?.participantId || !mesh) throw new Error('The room connection is not ready.');
  try {
    localPresentation = createLocalPresentation(stream, currentStreamSettings);
  } catch (error) {
    stopMediaStream(stream);
    throw error;
  }
  await localPresentation.start();
  for (const track of localSystemAudioTracks()) track.onended = () => void handleLocalSystemAudioEnded(track);
  const previous = presenters.get(signaling.participantId);
  const presenter = localPresenterInfo();
  upsertPresenter(presenter);
  attachLocalPreview(stream, presenter.id);
  await syncOutgoingLocalAudio();
  await syncNativeVideoTrack();

  if (session.isHost) {
    session.finishPresentation();
    broadcast({ type: 'stream-started', presenter });
    announceSystem('Host', previous?.kind === 'voice'
      ? 'started sharing a screen while transmitting voice.'
      : 'started sharing.', 'stream-started');
    connectLocalStreamToParticipants([...hostConnections.keys()]);
  } else if (viewerControl?.open) {
    viewerControl.send({
      type: 'stream-started',
      kind: presenter.kind,
      streamSettings: presenter.settings,
      audioEnabled: presenter.audioEnabled,
    });
  } else {
    throw new Error('The room connection is not ready.');
  }
  updateRoomUI();
}

function localPresenterInfo(): PresenterInfo {
  const settings: RoomStreamSettings = { ...currentStreamSettings };
  if (settings.codec === TEXT_CODEC_ID) {
    const capture = localPresentation?.videoTrack?.getSettings();
    const width = capture?.width;
    const height = capture?.height;
    if (width && height) settings.label = `Native resolution (${width} × ${height}) · ${settings.frameRate} fps · lossless`;
  }
  return {
    id: signaling?.participantId || '',
    name: session.isHost ? 'Host' : session.viewerName || 'You',
    isHost: session.isHost,
    kind: localPresentation ? 'screen' : 'voice',
    audioEnabled: localAudioIsEnabled(),
    settings,
  };
}

function connectLocalStreamToParticipants(participantIds: string[]) {
  for (const participantId of participantIds) connectLocalStreamTo(participantId);
  updateBandwidthEstimate();
}

function connectLocalStreamTo(participantId: string) {
  const channel = mesh?.peer(participantId)?.screen;
  if (!channel || !localPresentation) return;
  localPresentation.connect(participantId, channel);
  updateBandwidthEstimate();
}

function disconnectLocalStreamFrom(participantId: string) {
  localPresentation?.disconnect(participantId);
  updateBandwidthEstimate();
}

function attachIncomingTextStream(presenterId: string) {
  const presenter = presenters.get(presenterId);
  if (presenterId === signaling?.participantId || incomingTextReceivers.has(presenterId)
    || presenter?.kind !== 'screen' || presenter.settings.codec !== TEXT_CODEC_ID) return;
  const connection = peerChannels.get(presenterId)?.screen;
  const canvas = streamCardMedia<HTMLCanvasElement>(presenterId, 'canvas');
  if (!connection || !canvas) return;
  const receiver = new TextStreamReceiver(canvas, connection, () => setCardConnected(presenterId));
  incomingTextReceivers.set(presenterId, receiver);
  connection.on('close', () => {
    if (incomingTextReceivers.get(presenterId) === receiver) incomingTextReceivers.delete(presenterId);
  });
}

function receiveMediaTrack(peerId: string, track: MediaStreamTrack, streams: readonly MediaStream[]) {
  if (track.kind === 'video') {
    const stream = streams[0] ?? new MediaStream([track]);
    remoteVideoStreams.set(peerId, stream);
    attachIncomingNativeStream(peerId);
    track.addEventListener('ended', () => {
      if (remoteVideoStreams.get(peerId) === stream) remoteVideoStreams.delete(peerId);
    }, { once: true });
    return;
  }
  if (track.kind !== 'audio' || peerId === signaling?.participantId) return;
  const audio = remoteAudioElements.get(peerId) || document.createElement('audio');
  audio.autoplay = true;
  audio.srcObject = streams[0] ?? new MediaStream([track]);
  audio.muted = mutedPresenters.has(peerId);
  remoteAudioElements.set(peerId, audio);
  const name = presenters.get(peerId)?.name ?? participantNames.get(peerId) ?? 'participant';
  void audio.play().catch(() => showToast(`Click ${name}’s mute button to enable audio.`));
  track.addEventListener('ended', () => closeIncomingAudio(peerId), { once: true });
}

function attachIncomingNativeStream(presenterId: string) {
  const presenter = presenters.get(presenterId);
  const stream = remoteVideoStreams.get(presenterId);
  const video = streamCardMedia<HTMLVideoElement>(presenterId, 'video');
  if (!stream || !video || presenter?.kind !== 'screen' || presenter.settings.codec !== NATIVE_VIDEO_CODEC_ID) return;
  const connected = () => setCardConnected(presenterId);
  video.addEventListener('loadeddata', connected, { once: true });
  video.addEventListener('resize', connected, { once: true });
  video.addEventListener('playing', connected, { once: true });
  video.requestVideoFrameCallback?.(() => connected());
  video.srcObject = stream;
  if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0) connected();
  void video.play().catch(() => {});
}

function closeIncomingAudio(presenterId: string) {
  const audio = remoteAudioElements.get(presenterId);
  if (audio) audio.srcObject = null;
  remoteAudioElements.delete(presenterId);
}

function stopLocalPresentation() {
  if (!localPresentation) return;
  const presenterId = signaling?.participantId;
  disposeLocalPresentation();
  void syncOutgoingLocalAudio().catch((error) => showToast(errorMessage(error, 'Could not preserve microphone audio.'), 'error'));
  void mesh?.setVideoTrack(null);
  session.finishPresentation();
  if (localMicrophoneTracks().length) {
    publishLocalAudioState();
  } else if (presenterId) {
    removePresenter(presenterId);
    if (session.isHost) {
      broadcast({ type: 'stream-stopped', presenterId });
      announceSystem('Host', 'stopped sharing.', 'stream-stopped');
    } else {
      viewerControl?.send({ type: 'stop-presenting' });
    }
  } else if (!session.isHost) {
    viewerControl?.send({ type: 'stop-presenting' });
  }
  updateBandwidthEstimate();
  updateRoomUI();
}

function disposeLocalPresentation() {
  const presentation = localPresentation;
  localPresentation = undefined;
  stopLocalAudioMix();
  stopAdditionalAudioCapture();
  presentation?.stop();
  if (syntheticStreamTimer !== undefined) window.clearInterval(syntheticStreamTimer);
  syntheticStreamTimer = undefined;
  setShareAudioControlsDisabled(false);
}

function stopMediaStream(stream: MediaStream) {
  for (const track of stream.getTracks()) {
    track.onended = null;
    track.stop();
  }
}

function localSystemAudioTracks() {
  return localPresentation?.audioTracks() || [];
}

function localMicrophoneTracks() {
  return localMicrophoneCapture?.getAudioTracks().filter((track) => track.readyState === 'live') || [];
}

function localAudioSourceTracks() {
  return [...localSystemAudioTracks(), ...localMicrophoneTracks()];
}

function localAudioIsEnabled() {
  return localAudioSourceTracks().some((track) => track.enabled);
}

function localAudioStatus() {
  const systemAudio = localSystemAudioTracks().some((track) => track.enabled);
  const microphone = localMicrophoneTracks().some((track) => track.enabled);
  if (systemAudio && microphone) return 'audio + mic on';
  if (microphone) return 'mic on';
  if (systemAudio) return 'audio on';
  return 'audio off';
}

function stopLocalAudioMix() {
  const mix = localAudioMix;
  localAudioMix = undefined;
  if (!mix) return;
  for (const source of mix.sources) source.disconnect();
  mix.destination.disconnect();
  mix.track.stop();
  void mix.context.close().catch(() => {});
}

async function syncOutgoingLocalAudio() {
  const tracks = localAudioSourceTracks();
  stopLocalAudioMix();
  if (tracks.length < 2) {
    await mesh?.setAudioTrack(tracks[0] ?? null);
    return;
  }

  const context = new AudioContext({ latencyHint: 'interactive' });
  const destination = context.createMediaStreamDestination();
  const sources: MediaStreamAudioSourceNode[] = [];
  try {
    for (const track of tracks) {
      const source = context.createMediaStreamSource(new MediaStream([track]));
      source.connect(destination);
      sources.push(source);
    }
    const track = destination.stream.getAudioTracks()[0];
    if (!track) throw new Error('Could not create a mixed audio track.');
    localAudioMix = { context, destination, sources, track };
    void context.resume().catch(() => {});
    await mesh?.setAudioTrack(track);
  } catch (error) {
    for (const source of sources) source.disconnect();
    destination.disconnect();
    for (const track of destination.stream.getTracks()) track.stop();
    void context.close().catch(() => {});
    if (localAudioMix?.context === context) localAudioMix = undefined;
    throw error;
  }
}

async function captureAdditionalAudio() {
  if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('Audio sharing is not supported in this browser.');
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  if (!stream.getAudioTracks().some((track) => track.readyState === 'live')) {
    stopMediaStream(stream);
    throw new Error('Audio was not available for the selected screen. Enable audio in the browser picker.');
  }
  return stream;
}

function stopAdditionalAudioCapture(capture = additionalAudioCapture) {
  if (!capture) return;
  if (additionalAudioCapture === capture) additionalAudioCapture = undefined;
  stopMediaStream(capture);
}

function publishLocalAudioState() {
  const presenterId = signaling?.participantId;
  if (!presenterId) return;
  const previous = presenters.get(presenterId);
  if (!localPresentation && !localMicrophoneTracks().length) {
    if (previous?.kind !== 'voice') return;
    removePresenter(presenterId);
    if (session.isHost) {
      broadcast({ type: 'stream-stopped', presenterId });
      announceSystem('Host', 'stopped transmitting voice.', 'stream-stopped');
    } else {
      viewerControl?.send({ type: 'stop-presenting' });
    }
    return;
  }
  const presenter = localPresenterInfo();
  upsertPresenter(presenter);
  if (!previous || previous.kind !== presenter.kind) {
    if (session.isHost) {
      broadcast({ type: 'stream-started', presenter });
      const transition = previous?.kind === 'screen'
        ? 'stopped sharing the screen; microphone remains on.'
        : 'started transmitting voice.';
      announceSystem('Host', transition, 'audio');
    } else {
      viewerControl?.send({
        type: 'stream-started',
        kind: presenter.kind,
        streamSettings: presenter.settings,
        audioEnabled: presenter.audioEnabled,
      });
    }
    return;
  }
  if (previous?.audioEnabled === presenter.audioEnabled) return;
  if (session.isHost) {
    broadcast({ type: 'stream-audio', presenter });
    announceSystem('Host', presenter.audioEnabled ? 'resumed stream audio.' : 'stopped sending stream audio.', 'audio');
  } else {
    viewerControl?.send({ type: 'audio-changed', audioEnabled: presenter.audioEnabled });
  }
}

async function handleLocalSystemAudioEnded(track: MediaStreamTrack) {
  const presentation = localPresentation;
  if (!presentation || !presentation.stream.getTracks().includes(track)) return;
  const wasEnabled = track.enabled;
  track.onended = null;
  presentation.stream.removeTrack(track);
  if (additionalAudioCapture?.getTracks().includes(track)) stopAdditionalAudioCapture();
  try { await syncOutgoingLocalAudio(); }
  catch (error) { showToast(errorMessage(error, 'Could not update stream audio.'), 'error'); }
  publishLocalAudioState();
  updateRoomUI();
  updateBandwidthEstimate();
  if (wasEnabled) showToast('Screen audio ended.');
}

async function startLocalAudio() {
  const presentation = localPresentation;
  if (!presentation || audioCapturePending) return;
  audioCapturePending = true;
  updateRoomUI();
  showToast('Select a tab or screen and enable audio in the browser picker.');
  let capture: MediaStream | undefined;
  let track: MediaStreamTrack | undefined;
  try {
    capture = await captureAdditionalAudio();
    track = capture.getAudioTracks().find((candidate) => candidate.readyState === 'live');
    if (!track) throw new Error('Audio ended before it could be shared.');
    if (localPresentation !== presentation) {
      stopAdditionalAudioCapture(capture);
      return;
    }
    additionalAudioCapture = capture;
    presentation.stream.addTrack(track);
    track.onended = () => void handleLocalSystemAudioEnded(track as MediaStreamTrack);
    await syncOutgoingLocalAudio();
    setShareAudio(true);
    publishLocalAudioState();
    updateBandwidthEstimate();
    showToast('Stream audio started.');
  } catch (error) {
    if (track && presentation.stream.getTracks().includes(track)) {
      track.onended = null;
      presentation.stream.removeTrack(track);
    }
    if (capture) stopAdditionalAudioCapture(capture);
    try { await syncOutgoingLocalAudio(); } catch {}
    if (errorName(error) !== 'NotAllowedError') showToast(errorMessage(error, 'Could not start stream audio.'), 'error');
  } finally {
    audioCapturePending = false;
    updateRoomUI();
  }
}

async function toggleLocalAudio() {
  const tracks = localSystemAudioTracks();
  if (!tracks.length) {
    await startLocalAudio();
    return;
  }
  const enabled = !tracks.some((track) => track.enabled);
  localPresentation?.setAudioEnabled(enabled);
  publishLocalAudioState();
  updateRoomUI();
  updateBandwidthEstimate();
  showToast(enabled ? 'Screen audio resumed.' : 'Screen audio stopped.');
}

function stopLocalMicrophoneCapture(capture = localMicrophoneCapture) {
  if (!capture) return;
  if (localMicrophoneCapture === capture) localMicrophoneCapture = undefined;
  stopMediaStream(capture);
}

async function handleLocalMicrophoneEnded(track: MediaStreamTrack) {
  const capture = localMicrophoneCapture;
  if (!capture || !capture.getTracks().includes(track)) return;
  stopLocalMicrophoneCapture(capture);
  try { await syncOutgoingLocalAudio(); }
  catch (error) { showToast(errorMessage(error, 'Could not update microphone audio.'), 'error'); }
  publishLocalAudioState();
  updateRoomUI();
  updateBandwidthEstimate();
  showToast('Microphone sharing ended.');
}

async function startLocalMicrophone() {
  const participantId = signaling?.participantId;
  if (!participantId || !mesh || session.ended || microphoneCapturePending || localMicrophoneTracks().length) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    showToast('Microphone sharing is not supported in this browser.', 'error');
    return;
  }
  microphoneCapturePending = true;
  updateRoomUI();
  let capture: MediaStream | undefined;
  try {
    capture = await navigator.mediaDevices.getUserMedia({
      audio: { autoGainControl: true, echoCancellation: true, noiseSuppression: true },
      video: false,
    });
    const track = capture.getAudioTracks().find((candidate) => candidate.readyState === 'live');
    if (!track) throw new Error('No microphone audio was available.');
    if (session.ended || signaling?.participantId !== participantId || !mesh) {
      stopLocalMicrophoneCapture(capture);
      return;
    }
    track.contentHint = 'speech';
    localMicrophoneCapture = capture;
    track.onended = () => void handleLocalMicrophoneEnded(track);
    await syncOutgoingLocalAudio();
    publishLocalAudioState();
    updateBandwidthEstimate();
    showToast('Microphone sharing started.');
  } catch (error) {
    if (capture) stopLocalMicrophoneCapture(capture);
    try { await syncOutgoingLocalAudio(); } catch {}
    if (errorName(error) === 'NotAllowedError') {
      showToast('Microphone access was blocked. Allow microphone access in your browser settings and try again.', 'error');
    } else {
      showToast(errorMessage(error, 'Could not share the microphone.'), 'error');
    }
  } finally {
    microphoneCapturePending = false;
    updateRoomUI();
  }
}

async function stopLocalMicrophone() {
  if (!localMicrophoneCapture || microphoneCapturePending) return;
  stopLocalMicrophoneCapture();
  try { await syncOutgoingLocalAudio(); }
  catch (error) { showToast(errorMessage(error, 'Could not stop microphone sharing.'), 'error'); }
  publishLocalAudioState();
  updateRoomUI();
  updateBandwidthEstimate();
  showToast('Microphone sharing stopped.');
}

async function toggleLocalMicrophone() {
  if (localMicrophoneTracks().length) await stopLocalMicrophone();
  else await startLocalMicrophone();
}

function upsertPresenter(presenter: PresenterInfo) {
  const previous = presenters.get(presenter.id);
  if (previous && (previous.kind !== presenter.kind
    || (presenter.kind === 'screen' && previous.settings.codec !== presenter.settings.codec))) {
    incomingTextReceivers.get(presenter.id)?.close();
    incomingTextReceivers.delete(presenter.id);
    streamGrid.querySelector(`[data-presenter-id="${CSS.escape(presenter.id)}"]`)?.remove();
  }
  presenters.set(presenter.id, presenter);
  renderParticipantPresence();
  renderStreamCard(presenter);
  attachLocalPresentationPreview(presenter.id);
  attachIncomingTextStream(presenter.id);
  attachIncomingNativeStream(presenter.id);
  updateStreamGrid();
}

function removePresenter(presenterId: string) {
  presenters.delete(presenterId);
  renderParticipantPresence();
  incomingTextReceivers.get(presenterId)?.close();
  incomingTextReceivers.delete(presenterId);
  closeIncomingAudio(presenterId);
  mutedPresenters.delete(presenterId);
  streamGrid.querySelector(`[data-presenter-id="${CSS.escape(presenterId)}"]`)?.remove();
  updateStreamGrid();
}

function renderStreamCard(presenter: PresenterInfo) {
  let card = streamGrid.querySelector<HTMLElement>(`[data-presenter-id="${CSS.escape(presenter.id)}"]`);
  const isLocal = presenter.id === signaling?.participantId;
  const voiceOnly = presenter.kind === 'voice';
  if (!card) {
    card = document.createElement('article');
    card.className = 'stream-card connecting';
    card.dataset.presenterId = presenter.id;
    const media = document.createElement('div');
    media.className = 'stream-card-media';
    const visual = voiceOnly
      ? document.createElement('div')
      : document.createElement(isLocal || presenter.settings.codec === NATIVE_VIDEO_CODEC_ID ? 'video' : 'canvas');
    if (voiceOnly) {
      visual.className = 'voice-avatar-stage';
      visual.innerHTML = '<span class="voice-avatar" aria-hidden="true"></span><strong>Microphone live</strong>';
    } else {
      visual.setAttribute('playsinline', '');
      if (visual instanceof HTMLVideoElement) {
        visual.autoplay = true;
        // Audio uses a dedicated element. Muting the video sink allows playback
        // in duplicated and background tabs without fresh user activation.
        visual.muted = true;
      }
    }
    const loading = document.createElement('div');
    loading.className = 'stream-connecting';
    loading.innerHTML = '<span></span><b>Connecting stream…</b>';
    const fullscreen = document.createElement('button');
    fullscreen.className = 'stream-fullscreen';
    fullscreen.type = 'button';
    fullscreen.setAttribute('aria-label', 'Enter fullscreen');
    fullscreen.title = 'Enter fullscreen';
    fullscreen.innerHTML = `
      <svg class="fullscreen-enter" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5"/></svg>
      <svg class="fullscreen-exit" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 8h5V3M21 8h-5V3M3 16h5v5M21 16h-5v5"/></svg>`;
    fullscreen.addEventListener('click', () => void toggleStreamFullscreen(media));
    media.append(visual, loading, fullscreen);

    const footer = document.createElement('footer');
    footer.innerHTML = `
      <div class="stream-person"><span class="stream-avatar"></span><span><strong></strong><small></small></span></div>
      <div class="stream-card-actions"><span class="audio-state"></span><button class="stream-mute" type="button"><svg viewBox="0 0 24 24"><path d="M11 5 6.5 9H3v6h3.5L11 19V5ZM15 9a4 4 0 0 1 0 6M18 6a8 8 0 0 1 0 12"/><path class="muted-line" d="m4 4 16 16"/></svg><span></span></button></div>`;
    footer.querySelector<HTMLButtonElement>('.stream-mute')?.addEventListener('click', () => toggleRemoteMute(presenter.id));
    card.append(media, footer);
    streamGrid.append(card);
  }
  card.classList.toggle('local-stream', isLocal);
  card.classList.toggle('host-stream', presenter.isHost);
  card.classList.toggle('voice-only', voiceOnly);
  card.dataset.kind = presenter.kind;
  if (voiceOnly) card.classList.remove('connecting');
  const avatar = card.querySelector('.stream-avatar');
  const voiceAvatar = card.querySelector('.voice-avatar');
  const name = card.querySelector('.stream-person strong');
  const settings = card.querySelector('.stream-person small');
  const audioState = card.querySelector('.audio-state');
  const identity = presenter.isHost
    ? { emoji: '👑', color: 0 }
    : guestIdentityWithName(presenter.id, presenter.name);
  if (avatar) {
    avatar.className = `stream-avatar color-${identity.color}`;
    avatar.textContent = identity.emoji;
  }
  if (voiceAvatar) {
    voiceAvatar.className = `voice-avatar color-${identity.color}${presenter.isHost ? ' host' : ''}`;
    voiceAvatar.textContent = identity.emoji;
  }
  if (name) name.textContent = formatParticipantLabel(presenter.name, { isHost: presenter.isHost, isLocal });
  if (settings) settings.textContent = voiceOnly ? 'Voice transmission · microphone on' : presenter.settings.label;
  if (audioState) {
    audioState.textContent = presenter.audioEnabled ? voiceOnly ? 'Voice on' : 'Audio on' : 'No audio';
    audioState.classList.toggle('off', !presenter.audioEnabled);
  }
  updateMuteButton(presenter.id);
}

function attachLocalPreview(stream: MediaStream, presenterId: string) {
  const video = streamCardMedia<HTMLVideoElement>(presenterId, 'video');
  if (!video || video.srcObject === stream) return;
  video.srcObject = stream;
  void video.play().then(() => setCardConnected(presenterId)).catch(() => {});
}

/** Re-attaches the preview whenever a codec change rebuilds the local card. */
function attachLocalPresentationPreview(presenterId: string) {
  if (presenterId !== signaling?.participantId || !localPresentation) return;
  attachLocalPreview(localPresentation.stream, presenterId);
}

function streamCardMedia<ElementType extends HTMLVideoElement | HTMLCanvasElement>(presenterId: string, tag: 'video' | 'canvas') {
  return streamGrid.querySelector<ElementType>(`[data-presenter-id="${CSS.escape(presenterId)}"] ${tag}`);
}

async function toggleStreamFullscreen(media: HTMLElement) {
  try {
    if (document.fullscreenElement === media) await document.exitFullscreen();
    else await media.requestFullscreen();
  } catch {
    showToast('Fullscreen is not available in this browser.');
  }
}

function updateFullscreenButtons() {
  for (const button of streamGrid.querySelectorAll<HTMLButtonElement>('.stream-fullscreen')) {
    const active = document.fullscreenElement === button.parentElement;
    const label = active ? 'Exit fullscreen' : 'Enter fullscreen';
    button.classList.toggle('active', active);
    button.setAttribute('aria-label', label);
    button.title = label;
  }
}

function setCardConnected(presenterId: string) {
  streamGrid.querySelector(`[data-presenter-id="${CSS.escape(presenterId)}"]`)?.classList.remove('connecting');
}

function toggleRemoteMute(presenterId: string) {
  if (presenterId === signaling?.participantId) return;
  if (mutedPresenters.has(presenterId)) mutedPresenters.delete(presenterId);
  else mutedPresenters.add(presenterId);
  const audio = remoteAudioElements.get(presenterId);
  if (audio) {
    audio.muted = mutedPresenters.has(presenterId);
    if (!audio.muted) void audio.play().catch(() => {});
  }
  updateMuteButton(presenterId);
}

function updateMuteButton(presenterId: string) {
  const button = streamGrid.querySelector<HTMLButtonElement>(`[data-presenter-id="${CSS.escape(presenterId)}"] .stream-mute`);
  if (!button) return;
  const isLocal = presenterId === signaling?.participantId;
  const muted = isLocal || mutedPresenters.has(presenterId);
  button.classList.toggle('muted', muted);
  button.disabled = isLocal;
  button.setAttribute('aria-pressed', String(muted));
  button.setAttribute('aria-label', isLocal ? 'Your preview is muted' : muted ? 'Unmute this stream' : 'Mute this stream');
  const label = button.querySelector('span');
  if (label) label.textContent = isLocal ? 'Preview muted' : muted ? 'Unmute' : 'Mute';
}

function updateStreamGrid() {
  const count = presenters.size;
  streamsEmpty.hidden = count > 0;
  streamGrid.hidden = count === 0;
  streamGrid.dataset.count = String(count);
  $('#stream-count').textContent = count ? `${count} active ${count === 1 ? 'stream' : 'streams'}` : 'No active streams';
  updateRoomUI();
}

function updateRoomUI() {
  syncRoomStatus();
  const sharing = Boolean(localPresentation);
  const streamButton = $('#stream-button');
  streamButton.disabled = session.ended || session.presentationPending || (!session.isHost && !viewerControl?.open);
  streamButton.classList.toggle('stop-stream', sharing);
  const streamButtonLabel = streamButton.querySelector('span');
  if (streamButtonLabel) streamButtonLabel.textContent = sharing ? 'Stop sharing' : session.presentationPending ? 'Opening picker…' : 'Start sharing';
  const testStreamButton = $<HTMLButtonElement>('#test-stream-button');
  testStreamButton.disabled = sharing || session.presentationPending || session.ended || (!session.isHost && !viewerControl?.open);
  $('#your-stream-status').textContent = sharing
    ? `${currentStreamSettings.buttonLabel} · ${localAudioStatus()}`
    : localMicrophoneTracks().some((track) => track.enabled) ? 'Voice only · mic on'
    : session.presentationPending ? 'Starting…' : 'Not sharing';
  $('#share-audio-option').hidden = sharing;
  const audioButton = $('#local-audio-button');
  const hasAudio = localSystemAudioTracks().length > 0;
  const audioEnabled = localSystemAudioTracks().some((track) => track.enabled);
  audioButton.hidden = !sharing;
  audioButton.disabled = audioCapturePending;
  audioButton.classList.toggle('muted', hasAudio && !audioEnabled);
  audioButton.classList.toggle('needs-audio', sharing && !hasAudio);
  const audioAction = audioCapturePending ? 'Opening audio…' : !hasAudio ? 'Start audio' : audioEnabled ? 'Stop audio' : 'Resume audio';
  audioButton.setAttribute('aria-label', audioAction);
  audioButton.title = audioAction;
  const label = audioButton.querySelector('span');
  if (label) label.textContent = audioAction;
  const microphoneButton = $('#local-microphone-button');
  const microphoneActive = localMicrophoneTracks().some((track) => track.enabled);
  microphoneButton.hidden = session.ended;
  microphoneButton.disabled = microphoneCapturePending || !mesh || !signaling?.participantId;
  microphoneButton.classList.toggle('active', microphoneActive);
  microphoneButton.setAttribute('aria-pressed', String(microphoneActive));
  const microphoneAction = microphoneCapturePending ? 'Opening microphone…' : microphoneActive ? 'Stop sharing microphone' : 'Share microphone';
  microphoneButton.setAttribute('aria-label', microphoneAction);
  microphoneButton.title = microphoneAction;
  const microphoneLabel = microphoneButton.querySelector('span');
  if (microphoneLabel) microphoneLabel.textContent = microphoneAction;
  updateDropAvailability();
}

function syncRoomStatus(message = '') {
  const connecting = session.connection === 'connecting';
  const ended = session.connection === 'ended';
  roomStatus.hidden = !connecting && !ended;
  if (!connecting && !ended) return;
  roomStatus.dataset.mode = ended ? 'ended' : 'connecting';
  $('#room-status-spinner').hidden = ended;
  $('#room-status-home').hidden = !ended;
  $('#room-status-kicker').textContent = ended ? 'Disconnected' : 'Connecting';
  $('#room-status-title').textContent = ended ? 'You’re no longer connected' : 'Connecting to the room…';
  $('#room-status-message').textContent = message || (ended
    ? 'This room connection has ended.'
    : 'Hang tight while we establish a secure peer-to-peer connection.');
}

function updateParticipantCount(count: number) {
  if (!session.setParticipantCount(count)) return;
  const label = `${session.participantCount} ${session.participantCount === 1 ? 'participant' : 'participants'}`;
  document.querySelectorAll('[data-participant-count]').forEach((element) => { element.textContent = label; });
  updateBandwidthEstimate();
}

function syncSignalingParticipants(roomSignaling: RestSignalingSession) {
  participantIds.clear();
  participantNames.clear();
  participantIds.add(roomSignaling.hostId);
  participantNames.set(roomSignaling.hostId, 'Host');
  participantIds.add(roomSignaling.participantId);
  participantNames.set(roomSignaling.participantId, roomSignaling.participant.name);
  for (const participant of roomSignaling.participants) {
    participantIds.add(participant.id);
    participantNames.set(participant.id, participant.name);
  }
  renderParticipantPresence();
}

function uniqueGuestIdentity(participantId: string) {
  const usedNames = new Set([...hostConnections.values()].map((viewer) => viewer.name));
  for (let attempt = 0; attempt < guestIdentityCount; attempt += 1) {
    const identity = guestIdentity(participantId, attempt);
    if (!usedNames.has(identity.name)) return identity;
  }
  throw new Error('No anonymous guest identities are available.');
}

function participantInfo(id: string, name: string): ParticipantInfo {
  return { id, name, isHost: id === session.hostId };
}

function roomParticipants(): ParticipantInfo[] {
  return [participantInfo(session.hostId, 'Host'), ...[...hostConnections].map(([id, viewer]) => participantInfo(id, viewer.name))];
}

function rememberParticipant(participant: ParticipantInfo) {
  participantIds.add(participant.id);
  participantNames.set(participant.id, participant.name);
}

function renderParticipantPresence() {
  const container = document.querySelector<HTMLElement>('#participant-avatars');
  if (!container) return;
  container.replaceChildren();
  const localId = signaling?.participantId;
  const visible = [...participantIds].slice(0, 5);
  for (const participantId of visible) {
    const isHost = participantId === (signaling?.hostId || session.hostId);
    const isLocal = participantId === localId;
    const isSharing = presenters.has(participantId);
    const assignedName = participantNames.get(participantId);
    const identity = isHost
      ? { name: 'Host', emoji: '👑', color: 0 }
      : assignedName ? guestIdentityWithName(participantId, assignedName) : guestIdentity(participantId);
    const name = assignedName || identity.name;
    const label = formatParticipantLabel(name, { isHost, isLocal, isSharing });
    const avatar = document.createElement('button');
    avatar.type = 'button';
    avatar.className = `participant-avatar color-${identity.color}${isHost ? ' host' : ''}${isSharing ? ' sharing' : ''}`;
    avatar.textContent = identity.emoji;
    avatar.dataset.tooltip = label;
    avatar.setAttribute('aria-label', label);
    if (session.isHost && !isLocal) {
      avatar.classList.add('actionable');
      avatar.setAttribute('aria-haspopup', 'menu');
      avatar.setAttribute('aria-expanded', 'false');
      avatar.addEventListener('click', () => toggleParticipantMenu(avatar, participantId, name));
    }
    container.append(avatar);
  }
  const hidden = participantIds.size - visible.length;
  if (hidden > 0) {
    const overflow = document.createElement('span');
    overflow.className = 'participant-avatar participant-overflow';
    overflow.textContent = `+${hidden}`;
    overflow.tabIndex = 0;
    overflow.dataset.tooltip = `${hidden} more ${hidden === 1 ? 'participant' : 'participants'}`;
    overflow.setAttribute('aria-label', overflow.dataset.tooltip);
    container.append(overflow);
  }
  if (!$('#connection-check-panel').hidden) renderConnectivityResults();
}

function toggleParticipantMenu(anchor: HTMLButtonElement, participantId: string, participantName: string) {
  const existing = document.querySelector<HTMLElement>('.participant-menu');
  if (existing?.dataset.participantId === participantId) {
    closeParticipantMenu();
    return;
  }
  closeParticipantMenu();
  const menu = document.createElement('div');
  menu.className = 'participant-menu';
  menu.dataset.participantId = participantId;
  menu.setAttribute('role', 'menu');
  const kickButton = document.createElement('button');
  kickButton.type = 'button';
  kickButton.className = 'participant-menu-kick';
  kickButton.setAttribute('role', 'menuitem');
  kickButton.textContent = `Kick ${participantName}`;
  kickButton.addEventListener('click', () => void kickParticipant(participantId, participantName));
  menu.append(kickButton);
  anchor.setAttribute('aria-expanded', 'true');
  anchor.after(menu);
  kickButton.focus();
}

function closeParticipantMenu() {
  const menu = document.querySelector<HTMLElement>('.participant-menu');
  if (!menu) return;
  menu.parentElement?.querySelector<HTMLButtonElement>('.participant-avatar[aria-expanded="true"]')?.setAttribute('aria-expanded', 'false');
  menu.remove();
}

async function kickParticipant(participantId: string, participantName: string) {
  const viewer = hostConnections.get(participantId);
  if (!session.isHost || !viewer || !signaling) return;
  closeParticipantMenu();
  try {
    if (viewer.control.open) viewer.control.send({ type: 'kicked' });
    const response = await fetch(appPath(`api/rooms/${signaling.roomId}/participants/${encodeURIComponent(participantId)}`), {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${signaling.participantToken}`,
        'X-Participant-Id': signaling.participantId,
      },
    });
    if (!response.ok) throw new Error('The participant could not be removed.');
    removeViewer(participantId, viewer.control);
    showToast(`${participantName} was kicked from the room.`);
  } catch (error) {
    showToast(errorMessage(error, 'Could not kick this participant.'), 'error');
  }
}

function toggleConnectivityPanel(force?: boolean) {
  const panel = $<HTMLElement>('#connection-check-panel');
  const shouldOpen = force ?? panel.hidden;
  panel.hidden = !shouldOpen;
  $('#connection-check-button').setAttribute('aria-expanded', String(shouldOpen));
  if (shouldOpen) {
    renderConnectivityResults();
    void runConnectivityChecks();
  } else {
    connectivityRun += 1;
    connectivityTesting = false;
    cancelConnectivityRequests('Connection check stopped.');
  }
}

async function runConnectivityChecks() {
  const panel = $<HTMLElement>('#connection-check-panel');
  if (panel.hidden) return;
  const run = ++connectivityRun;
  connectivityTesting = true;
  cancelConnectivityRequests('A new connection check started.');
  const localId = signaling?.participantId;
  const peerIds = [...participantIds].filter((id) => id !== localId);
  connectivityResults.clear();
  for (const peerId of peerIds) connectivityResults.set(peerId, { status: 'testing' });
  setConnectivitySummary(peerIds.length ? 'testing' : 'idle', peerIds.length ? 'Checking every peer…' : 'No peers to check', peerIds.length
    ? 'Measuring ping, transfer speed, packet loss, and connection route.'
    : 'Invite someone to the room, then run the check again.');
  syncConnectivityRunButton();
  renderConnectivityResults();
  if (!peerIds.length) {
    connectivityTesting = false;
    syncConnectivityRunButton();
    return;
  }

  let cursor = 0;
  const worker = async () => {
    while (cursor < peerIds.length && run === connectivityRun && !panel.hidden) {
      const peerId = peerIds[cursor++];
      try {
        connectivityResults.set(peerId, await testPeerConnectivity(peerId));
      } catch (error) {
        connectivityResults.set(peerId, {
          status: 'error',
          quality: 'poor',
          error: errorMessage(error, 'This peer did not respond to the check.'),
        });
      }
      if (run === connectivityRun && !panel.hidden) renderConnectivityResults();
    }
  };
  await Promise.all(Array.from({ length: Math.min(2, peerIds.length) }, worker));
  if (run !== connectivityRun || panel.hidden) return;
  connectivityTesting = false;
  syncConnectivityRunButton();
  updateConnectivitySummary();
}

async function testPeerConnectivity(peerId: string): Promise<ConnectivityResult> {
  const channel = peerChannels.get(peerId)?.diagnostics;
  if (!channel) throw new Error('Waiting for a direct peer connection.');
  await waitForConnectivityChannel(channel);
  const pingSamples: number[] = [];
  for (let sample = 0; sample < 3; sample += 1) pingSamples.push(await measureConnectivityPing(channel));
  const downloadBps = await measureConnectivityDownload(channel);
  const uploadBps = await measureConnectivityUpload(channel);
  const stats = await mesh?.connectionStats(peerId).catch(() => undefined);
  const pingMs = median(pingSamples);
  const quality = connectionQuality(pingMs, downloadBps, uploadBps, stats?.packetLossPercent);
  return {
    status: 'complete',
    quality,
    pingMs,
    downloadBps,
    uploadBps,
    packetLossPercent: stats?.packetLossPercent,
    route: stats?.route ?? 'unknown',
  };
}

function handleConnectivityMessage(peer: RtcPeerChannels, value: unknown) {
  const message = connectivityMessage(value);
  if (!message) return;
  const { diagnostics: channel, peerId } = peer;
  const key = message.id;
  if (message.type === 'connectivity-ping') {
    if (channel.open) channel.send({ type: 'connectivity-pong', id: key });
    return;
  }
  if (message.type === 'connectivity-pong') {
    const pending = pendingConnectivityPings.get(key);
    if (!pending || pending.peerId !== peerId) return;
    clearTimeout(pending.timer);
    pendingConnectivityPings.delete(key);
    pending.resolve(performance.now() - pending.startedAt);
    return;
  }
  if (message.type === 'connectivity-download-request') {
    const now = performance.now();
    const lastResponse = connectivityDownloadResponseAt.get(peerId);
    if (lastResponse !== undefined && now - lastResponse < 750) return;
    connectivityDownloadResponseAt.set(peerId, now);
    void sendConnectivityBurst(channel, key, 'download').catch(() => {});
    return;
  }
  if (message.type === 'connectivity-download-start') {
    const pending = pendingConnectivityDownloads.get(key);
    if (!pending || pending.peerId !== peerId) return;
    pending.startedAt = undefined;
    pending.bytes = 0;
    pending.chunks = 0;
    return;
  }
  if (message.type === 'connectivity-download-chunk') {
    const pending = pendingConnectivityDownloads.get(key);
    if (!pending || pending.peerId !== peerId) return;
    if (!validConnectivityChunk(message, pending.chunks)) {
      failConnectivityTransfer(pendingConnectivityDownloads, key, 'The download probe was malformed.');
      return;
    }
    pending.startedAt ??= performance.now();
    pending.bytes += message.payload.byteLength;
    pending.chunks += 1;
    return;
  }
  if (message.type === 'connectivity-download-complete') {
    finishConnectivityTransfer(pendingConnectivityDownloads, key, peerId);
    return;
  }
  if (message.type === 'connectivity-upload-start') {
    for (const [incomingKey, incoming] of incomingConnectivityUploads) {
      if (incoming.peerId !== peerId) continue;
      clearTimeout(incoming.timer);
      incomingConnectivityUploads.delete(incomingKey);
    }
    const incoming: IncomingConnectivityTransfer = {
      peerId,
      bytes: 0,
      chunks: 0,
      timer: setTimeout(() => incomingConnectivityUploads.delete(key), 8_000),
    };
    incomingConnectivityUploads.set(key, incoming);
    return;
  }
  if (message.type === 'connectivity-upload-chunk') {
    const incoming = incomingConnectivityUploads.get(key);
    if (!incoming || incoming.peerId !== peerId) return;
    if (!validConnectivityChunk(message, incoming.chunks)) {
      clearTimeout(incoming.timer);
      incomingConnectivityUploads.delete(key);
      return;
    }
    incoming.startedAt ??= performance.now();
    incoming.bytes += message.payload.byteLength;
    incoming.chunks += 1;
    return;
  }
  if (message.type === 'connectivity-upload-complete') {
    const incoming = incomingConnectivityUploads.get(key);
    if (!incoming || incoming.peerId !== peerId || !incoming.startedAt
      || incoming.bytes !== CONNECTIVITY_PROBE_BYTES || incoming.chunks !== CONNECTIVITY_CHUNKS) return;
    clearTimeout(incoming.timer);
    incomingConnectivityUploads.delete(key);
    if (channel.open) channel.send({
      type: 'connectivity-upload-result',
      id: key,
      bytes: incoming.bytes,
      durationMs: Math.max(1, performance.now() - incoming.startedAt),
    });
    return;
  }
  if (message.type === 'connectivity-upload-result') {
    const pending = pendingConnectivityUploads.get(key);
    if (!pending || pending.peerId !== peerId || message.bytes !== CONNECTIVITY_PROBE_BYTES
      || typeof message.durationMs !== 'number' || !Number.isFinite(message.durationMs)
      || message.durationMs <= 0 || message.durationMs > 30_000) return;
    clearTimeout(pending.timer);
    pendingConnectivityUploads.delete(key);
    pending.resolve((message.bytes * 8) / (message.durationMs / 1_000));
  }
}

function connectivityMessage(value: unknown): (Record<string, unknown> & { type: string; id: string }) | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const message = value as Record<string, unknown>;
  if (typeof message.type !== 'string' || !message.type.startsWith('connectivity-')
    || typeof message.id !== 'string' || !/^[a-z0-9-]{8,80}$/i.test(message.id)) return undefined;
  return message as Record<string, unknown> & { type: string; id: string };
}

function validConnectivityChunk(
  message: Record<string, unknown>,
  expectedSequence: number,
): message is Record<string, unknown> & { payload: Uint8Array } {
  return message.sequence === expectedSequence
    && message.total === CONNECTIVITY_CHUNKS
    && message.payload instanceof Uint8Array
    && message.payload.byteLength === CONNECTIVITY_CHUNK_BYTES;
}

function measureConnectivityPing(channel: RtcChannel) {
  return new Promise<number>((resolve, reject) => {
    const id = connectivityProbeId();
    const pending: PendingConnectivityPing = {
      peerId: channel.peerId,
      startedAt: performance.now(),
      resolve,
      reject,
      timer: setTimeout(() => {
        pendingConnectivityPings.delete(id);
        reject(new Error('Ping timed out.'));
      }, 2_500),
    };
    pendingConnectivityPings.set(id, pending);
    try { channel.send({ type: 'connectivity-ping', id }); }
    catch (error) {
      clearTimeout(pending.timer);
      pendingConnectivityPings.delete(id);
      reject(error instanceof Error ? error : new Error('Could not send the ping.'));
    }
  });
}

function measureConnectivityDownload(channel: RtcChannel) {
  return new Promise<number>((resolve, reject) => {
    const id = connectivityProbeId();
    const pending = connectivityTransfer(channel.peerId, resolve, reject, () => pendingConnectivityDownloads.delete(id));
    pendingConnectivityDownloads.set(id, pending);
    try { channel.send({ type: 'connectivity-download-request', id }); }
    catch (error) {
      clearTimeout(pending.timer);
      pendingConnectivityDownloads.delete(id);
      reject(error instanceof Error ? error : new Error('Could not start the download check.'));
    }
  });
}

function measureConnectivityUpload(channel: RtcChannel) {
  return new Promise<number>((resolve, reject) => {
    const id = connectivityProbeId();
    const pending = connectivityTransfer(channel.peerId, resolve, reject, () => pendingConnectivityUploads.delete(id));
    pendingConnectivityUploads.set(id, pending);
    void sendConnectivityBurst(channel, id, 'upload').catch((error) => {
      if (!pendingConnectivityUploads.delete(id)) return;
      clearTimeout(pending.timer);
      reject(error instanceof Error ? error : new Error('Could not finish the upload check.'));
    });
  });
}

function connectivityTransfer(peerId: string, resolve: (bitsPerSecond: number) => void, reject: (error: Error) => void, expire: () => void): PendingConnectivityTransfer {
  return {
    peerId,
    bytes: 0,
    chunks: 0,
    resolve,
    reject,
    timer: setTimeout(() => {
      expire();
      reject(new Error('Speed check timed out.'));
    }, 8_000),
  };
}

async function sendConnectivityBurst(channel: RtcChannel, id: string, direction: 'download' | 'upload') {
  if (!channel.open) throw new Error('The peer connection is not ready.');
  channel.send({ type: `connectivity-${direction}-start`, id });
  for (let sequence = 0; sequence < CONNECTIVITY_CHUNKS; sequence += 1) {
    await waitForConnectivityBuffer(channel);
    channel.send({
      type: `connectivity-${direction}-chunk`,
      id,
      sequence,
      total: CONNECTIVITY_CHUNKS,
      payload: connectivityProbeChunk,
    });
    if (sequence % 4 === 3) await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  channel.send({ type: `connectivity-${direction}-complete`, id });
}

async function waitForConnectivityBuffer(channel: RtcChannel) {
  const deadline = performance.now() + 5_000;
  while (channel.bufferedAmount > CONNECTIVITY_BUFFER_LIMIT) {
    if (!channel.open) throw new Error('The peer disconnected during the speed check.');
    if (performance.now() >= deadline) throw new Error('The connection is too congested to finish the speed check.');
    await new Promise<void>((resolve) => setTimeout(resolve, 12));
  }
}

function waitForConnectivityChannel(channel: RtcChannel) {
  if (channel.open) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      channel.off('open', opened);
      channel.off('close', closed);
      if (error) reject(error);
      else resolve();
    };
    const opened = () => finish();
    const closed = () => finish(new Error('The peer disconnected before the check started.'));
    const timer = setTimeout(() => finish(new Error('Waiting for the peer connection timed out.')), 4_000);
    channel.on('open', opened);
    channel.on('close', closed);
  });
}

function finishConnectivityTransfer(pendingTransfers: Map<string, PendingConnectivityTransfer>, id: string, peerId: string) {
  const pending = pendingTransfers.get(id);
  if (!pending || pending.peerId !== peerId || !pending.startedAt
    || pending.bytes !== CONNECTIVITY_PROBE_BYTES || pending.chunks !== CONNECTIVITY_CHUNKS) {
    if (pending) failConnectivityTransfer(pendingTransfers, id, 'The speed check returned incomplete data.');
    return;
  }
  clearTimeout(pending.timer);
  pendingTransfers.delete(id);
  const durationMs = Math.max(1, performance.now() - pending.startedAt);
  pending.resolve((pending.bytes * 8) / (durationMs / 1_000));
}

function failConnectivityTransfer(pendingTransfers: Map<string, PendingConnectivityTransfer>, id: string, message: string) {
  const pending = pendingTransfers.get(id);
  if (!pending) return;
  clearTimeout(pending.timer);
  pendingTransfers.delete(id);
  pending.reject(new Error(message));
}

function cancelPeerConnectivity(peerId: string, message: string) {
  for (const [id, pending] of pendingConnectivityPings) {
    if (pending.peerId !== peerId) continue;
    clearTimeout(pending.timer);
    pendingConnectivityPings.delete(id);
    pending.reject(new Error(message));
  }
  for (const transfers of [pendingConnectivityDownloads, pendingConnectivityUploads]) {
    for (const [id, pending] of transfers) {
      if (pending.peerId !== peerId) continue;
      clearTimeout(pending.timer);
      transfers.delete(id);
      pending.reject(new Error(message));
    }
  }
  for (const [id, incoming] of incomingConnectivityUploads) {
    if (incoming.peerId !== peerId) continue;
    clearTimeout(incoming.timer);
    incomingConnectivityUploads.delete(id);
  }
}

function cancelConnectivityRequests(message: string) {
  const peerIds = new Set([
    ...[...pendingConnectivityPings.values()].map(({ peerId }) => peerId),
    ...[...pendingConnectivityDownloads.values()].map(({ peerId }) => peerId),
    ...[...pendingConnectivityUploads.values()].map(({ peerId }) => peerId),
    ...[...incomingConnectivityUploads.values()].map(({ peerId }) => peerId),
  ]);
  for (const peerId of peerIds) cancelPeerConnectivity(peerId, message);
}

function connectivityProbeId() {
  return `probe-${randomId()}`;
}

function median(values: number[]) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function connectionQuality(pingMs: number, downloadBps: number, uploadBps: number, packetLossPercent?: number): ConnectivityQuality {
  const loss = packetLossPercent ?? 0;
  if (pingMs < 120 && downloadBps >= 5_000_000 && uploadBps >= 3_000_000 && loss < 2) return 'good';
  if (pingMs < 250 && downloadBps >= 1_000_000 && uploadBps >= 1_000_000 && loss < 5) return 'fair';
  return 'poor';
}

function renderConnectivityResults() {
  const container = $('#connection-check-results');
  const localId = signaling?.participantId;
  const peerIds = [...participantIds].filter((id) => id !== localId);
  container.replaceChildren();
  if (!peerIds.length) {
    const empty = document.createElement('p');
    empty.className = 'connection-check-empty';
    empty.textContent = 'You’re the only person here. Connection results will appear after someone joins.';
    container.append(empty);
    return;
  }
  for (const peerId of peerIds) container.append(connectivityResultCard(peerId, connectivityResults.get(peerId)));
}

function connectivityResultCard(peerId: string, result?: ConnectivityResult) {
  const isHost = peerId === (signaling?.hostId || session.hostId);
  const assignedName = participantNames.get(peerId);
  const identity = isHost
    ? { name: 'Host', emoji: '👑' }
    : assignedName ? guestIdentityWithName(peerId, assignedName) : guestIdentity(peerId);
  const article = document.createElement('article');
  const status = result?.status ?? (connectivityTesting ? 'testing' : 'idle');
  article.className = 'connection-peer';
  article.dataset.quality = status === 'complete' ? result?.quality ?? 'poor' : status;
  article.innerHTML = `
    <div class="connection-peer-heading">
      <div class="connection-peer-person"><span class="connection-peer-avatar"></span><span><strong></strong><small></small></span></div>
      <span class="connection-peer-quality"></span>
    </div>`;
  const avatar = article.querySelector<HTMLElement>('.connection-peer-avatar');
  const name = article.querySelector<HTMLElement>('.connection-peer-person strong');
  const detail = article.querySelector<HTMLElement>('.connection-peer-person small');
  const quality = article.querySelector<HTMLElement>('.connection-peer-quality');
  if (avatar) avatar.textContent = identity.emoji;
  if (name) name.textContent = assignedName || identity.name;
  if (detail) detail.textContent = isHost ? 'Room host' : 'Peer connection';
  if (quality) quality.textContent = status === 'testing' ? 'Checking' : status === 'error' ? 'Unavailable' : status === 'idle' ? 'Not tested' : result?.quality ?? 'Unknown';
  if (status === 'error') {
    const error = document.createElement('p');
    error.className = 'connection-peer-error';
    error.textContent = result?.error ?? 'This peer did not respond to the check.';
    article.append(error);
    return article;
  }
  const metrics = document.createElement('div');
  metrics.className = 'connection-peer-metrics';
  const values = status === 'complete' ? [
    `${Math.round(result?.pingMs ?? 0)} ms`,
    formatConnectivitySpeed(result?.downloadBps),
    formatConnectivitySpeed(result?.uploadBps),
    result?.packetLossPercent === undefined ? '—' : `${result.packetLossPercent.toFixed(result.packetLossPercent < 1 ? 1 : 0)}%`,
  ] : status === 'testing' ? ['Checking', 'Checking', 'Checking', 'Checking'] : ['—', '—', '—', '—'];
  ['Ping', 'Down', 'Up', 'Loss'].forEach((label, index) => {
    const metric = document.createElement('span');
    metric.className = 'connection-metric';
    const metricLabel = document.createElement('small');
    const metricValue = document.createElement('strong');
    metricLabel.textContent = label;
    metricValue.textContent = values[index];
    metric.append(metricLabel, metricValue);
    metrics.append(metric);
  });
  article.append(metrics);
  if (detail && status === 'complete') detail.textContent = result?.route === 'relay' ? 'Relayed connection' : result?.route === 'direct' ? 'Direct connection' : 'Connection route unavailable';
  return article;
}

function updateConnectivitySummary() {
  const results = [...connectivityResults.values()];
  const complete = results.filter((result) => result.status === 'complete');
  const hasErrors = results.some((result) => result.status === 'error');
  const qualities = complete.map((result) => result.quality);
  const quality: ConnectivityQuality = hasErrors || qualities.includes('poor')
    ? 'poor'
    : qualities.includes('fair') ? 'fair' : 'good';
  const title = quality === 'good' ? 'Connections look great' : quality === 'fair' ? 'Connections look usable' : 'Some connections need attention';
  const detail = hasErrors
    ? 'At least one peer did not finish the check. They may still be connecting.'
    : quality === 'good' ? 'Low latency and enough peer-to-peer bandwidth for sharing.'
      : quality === 'fair' ? 'Sharing should work, but quality may adapt during busy moments.'
        : 'High latency, packet loss, or limited bandwidth may affect sharing.';
  setConnectivitySummary(quality, title, detail);
}

function setConnectivitySummary(quality: ConnectivityQuality | 'idle' | 'testing', title: string, detail: string) {
  const summary = $('#connection-check-summary');
  summary.dataset.quality = quality;
  const titleElement = summary.querySelector('strong');
  const detailElement = summary.querySelector('small');
  if (titleElement) titleElement.textContent = title;
  if (detailElement) detailElement.textContent = detail;
}

function syncConnectivityRunButton() {
  const button = $<HTMLButtonElement>('#connection-check-run');
  button.disabled = connectivityTesting;
  button.textContent = connectivityTesting ? 'Checking…' : 'Run again';
}

function formatConnectivitySpeed(bitsPerSecond?: number) {
  if (!bitsPerSecond || !Number.isFinite(bitsPerSecond)) return '—';
  const megabits = bitsPerSecond / 1_000_000;
  return `${megabits >= 10 ? Math.round(megabits) : megabits.toFixed(1)} Mbps`;
}

function broadcastParticipantCount() {
  updateParticipantCount(hostConnections.size + 1);
  broadcast({ type: 'participant-count', participantCount: hostConnections.size + 1 });
}

function removeViewer(viewerId: string, expectedConnection?: RtcChannel) {
  const viewer = hostConnections.get(viewerId);
  if (!viewer || (expectedConnection && viewer.control !== expectedConnection)) return;
  hostConnections.delete(viewerId);
  participantIds.delete(viewerId);
  participantNames.delete(viewerId);
  connectivityResults.delete(viewerId);
  cancelPeerConnectivity(viewerId, 'The peer left the room.');
  renderParticipantPresence();
  peerChannels.delete(viewerId);
  viewer.control.close();
  if (mesh?.peer(viewerId)) mesh.closePeer(viewerId);
  disconnectLocalStreamFrom(viewerId);
  if (presenters.has(viewerId)) {
    removePresenter(viewerId);
    broadcast({ type: 'stream-stopped', presenterId: viewerId });
    announceSystem(viewer.name, 'stopped sharing.', 'stream-stopped');
  }
  for (const { control } of hostConnections.values()) control.send({ type: 'participant-left', peerId: viewerId });
  announceSystem(viewer.name, 'left the room.', 'left');
  broadcastParticipantCount();
}

function handlePeerClosed(peerId: string) {
  drop.unregisterPeer(peerId);
  peerChannels.delete(peerId);
  connectivityResults.delete(peerId);
  cancelPeerConnectivity(peerId, 'The peer disconnected during the check.');
  incomingTextReceivers.get(peerId)?.close();
  incomingTextReceivers.delete(peerId);
  remoteVideoStreams.delete(peerId);
  closeIncomingAudio(peerId);
  if (session.isHost) removeViewer(peerId);
  else if (peerId === session.hostId) endViewer('The room is no longer available.');
  else {
    disconnectLocalStreamFrom(peerId);
    if (presenters.has(peerId)) removePresenter(peerId);
  }
}

async function setQuality(name: QualityName, customSettings?: NativeVideoSettings) {
  const settings = name === 'custom' ? customSettings : qualityPresets[name];
  if (!settings) return;
  const previousCodec = currentStreamSettings.codec;
  currentStreamSettings = { ...settings };
  if (localPresentation && previousCodec !== settings.codec) {
    const stream = localPresentation.stream;
    localPresentation.stop(false);
    localPresentation = createLocalPresentation(stream, currentStreamSettings);
    await localPresentation.start();
    connectLocalStreamToParticipants(session.isHost ? [...hostConnections.keys()] : [...peerChannels.keys()]);
  } else {
    localPresentation?.updateSettings(currentStreamSettings);
  }
  await syncNativeVideoTrack();
  $('#quality-label').textContent = settings.buttonLabel;
  document.querySelectorAll<HTMLElement>('[data-quality]').forEach((button) => {
    button.classList.toggle('active', button.dataset.quality === name);
  });
  $('#custom-quality-panel').hidden = name !== 'custom';
  document.querySelector('[data-quality="custom"]')?.setAttribute('aria-expanded', String(name === 'custom'));
  updateBandwidthEstimate();
  positionQualityMenu();
  if (localPresentation) {
    const presenter = localPresenterInfo();
    upsertPresenter(presenter);
    if (session.isHost) {
      broadcast({ type: 'stream-settings', presenter });
      announceSystem('Host', `changed stream settings to ${settings.buttonLabel} (${settings.label}).`, 'settings');
    } else {
      viewerControl?.send({ type: 'settings-changed', streamSettings: presenter.settings });
    }
  } else if (!room.hidden) {
    if (session.isHost) {
      announceSystem('Host', `selected ${settings.buttonLabel} (${settings.label}) for their next stream.`, 'settings');
    } else {
      viewerControl?.send({ type: 'settings-selected', streamSettings: settings });
    }
  }
  showToast(`${settings.buttonLabel}: ${settings.label}.`);
}

function openCustomQuality() {
  document.querySelectorAll<HTMLElement>('[data-quality]').forEach((button) => {
    button.classList.toggle('active', button.dataset.quality === 'custom');
  });
  $('#custom-quality-panel').hidden = false;
  document.querySelector('[data-quality="custom"]')?.setAttribute('aria-expanded', 'true');
  positionQualityMenu();
}

function customVideoSettings(): NativeVideoSettings {
  const [width, height] = ($('#custom-resolution').value || '1920x1080').split('x').map(Number);
  const frameRate = Number($('#custom-frame-rate').value) || 30;
  const compression = $('#custom-compression').value as NativeVideoSettings['compression'];
  const pixelsPerSecond = width * height * frameRate;
  const bitsPerPixel = compression === 'high' ? 0.045 : compression === 'low' ? 0.1 : 0.07;
  const bitrate = Math.max(500_000, Math.round(pixelsPerSecond * bitsPerPixel / 100_000) * 100_000);
  const resolutionLabel = height === 2160 ? '4K' : `${height}p`;
  return {
    codec: NATIVE_VIDEO_CODEC_ID,
    width,
    height,
    frameRate,
    bitrate,
    compression,
    label: `${resolutionLabel} · ${frameRate} fps · ${compression} compression`,
    buttonLabel: 'Custom',
  };
}

function updateBandwidthEstimate() {
  const audience = Math.max(1, session.participantCount - 1);
  const perPeer = currentStreamSettings.codec === NATIVE_VIDEO_CODEC_ID
    ? currentStreamSettings.bitrate / 1_000_000
    : currentStreamSettings.frameRate * 0.35;
  const estimated = perPeer * audience;
  $('#bandwidth-total').textContent = `≈${formatMbps(estimated)} Mbps`;
  $('#bandwidth-detail').textContent = `${currentStreamSettings.codec === TEXT_CODEC_ID ? 'Content-dependent lossless deltas' : `Up to ${formatMbps(perPeer)} Mbps`} × ${audience} ${audience === 1 ? 'peer' : 'peers'}`;
  $('#bandwidth-capacity').textContent = currentStreamSettings.codec === TEXT_CODEC_ID
    ? 'Text mode prioritizes pixel-perfect detail over motion.'
    : 'Native WebRTC adapts below this limit when the connection needs it.';
}

function formatMbps(value: number) {
  return value.toFixed(1).replace(/\.0$/, '');
}

function closeQualityMenu() {
  qualityMenu.hidden = true;
  qualityMenuAnchor = null;
  document.querySelectorAll('[data-quality-trigger]').forEach((button) => button.setAttribute('aria-expanded', 'false'));
}

function toggleQualityMenu(button: HTMLElement) {
  const reopen = qualityMenu.hidden || qualityMenuAnchor !== button;
  closeQualityMenu();
  if (!reopen) return;
  qualityMenuAnchor = button;
  qualityMenu.hidden = false;
  positionQualityMenu();
  button.setAttribute('aria-expanded', 'true');
}

function positionQualityMenu() {
  if (!qualityMenuAnchor || qualityMenu.hidden) return;
  const margin = 12;
  const gap = 9;
  const anchor = qualityMenuAnchor.getBoundingClientRect();
  const spaceAbove = anchor.top - gap - margin;
  const spaceBelow = window.innerHeight - anchor.bottom - gap - margin;
  const above = spaceAbove >= spaceBelow;
  qualityMenu.style.maxHeight = `${Math.max(220, Math.min(690, above ? spaceAbove : spaceBelow))}px`;
  const width = qualityMenu.offsetWidth;
  const height = qualityMenu.offsetHeight;
  const left = Math.max(margin, Math.min(anchor.right - width, window.innerWidth - width - margin));
  const top = above
    ? Math.max(margin, anchor.top - gap - height)
    : Math.min(anchor.bottom + gap, Math.max(margin, window.innerHeight - height - margin));
  qualityMenu.style.left = `${Math.round(left)}px`;
  qualityMenu.style.top = `${Math.round(top)}px`;
}

function makeChatMessage({ sender, senderId = '', author, text }: {
  sender: 'host' | 'viewer';
  senderId?: string;
  author: string;
  text: string;
}): ChatMessage {
  return { type: 'chat', id: makeId(), sender, senderId, author, text, sentAt: Date.now() };
}

function makeActivity(author: string, text: string, activity: ActivityKind): ChatActivity {
  return { type: 'chat-activity', id: makeId(), activity, author, text, occurredAt: Date.now() };
}

function announceSystem(author: string, text: string, activity: ActivityKind) {
  if (!session.isHost) return;
  const entry = makeActivity(author, text, activity);
  rememberChatEntry(entry);
  appendChatEntry(entry);
  broadcast(entry);
}

function makeId() {
  return randomId();
}

function randomId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function rememberChatEntry(entry: ChatEntry) {
  chatHistory.push(entry);
  if (chatHistory.length > 100) chatHistory.shift();
}

function broadcast(message: object) {
  for (const { control } of hostConnections.values()) {
    if (control.open) control.send(message);
  }
}

function loadChatHistory(messages: ChatEntry[]) {
  for (const entry of messages) appendChatEntry(entry, false);
}

function appendChatEntry(entry: ChatEntry, playSound = true) {
  if (entry.type === 'chat-activity') appendChatActivity(entry, playSound);
  else appendChatMessage(entry, playSound);
}

function appendChatActivity(activity: ChatActivity, playSound = true) {
  const container = room.querySelector<HTMLElement>('[data-chat-messages]');
  if (!container || container.querySelector(`[data-message-id="${CSS.escape(activity.id)}"]`)) return;
  container.querySelector('[data-chat-empty]')?.remove();
  const item = document.createElement('div');
  item.className = `chat-activity activity-${activity.activity}`;
  item.dataset.messageId = activity.id;
  const icon = document.createElement('i');
  const text = document.createElement('span');
  const author = document.createElement('strong');
  const time = document.createElement('time');
  author.textContent = activity.author;
  text.append(author, ` ${activity.text}`);
  time.dateTime = new Date(activity.occurredAt).toISOString();
  time.dataset.elapsedAt = String(activity.occurredAt);
  time.textContent = formatElapsedTime(activity.occurredAt);
  item.append(icon, text, time);
  container.append(item);
  trimChatEntries(container);
  container.scrollTop = container.scrollHeight;
  if (playSound) {
    playChatSound();
    if (activity.activity === 'joined' || activity.activity === 'left') {
      roomNotifications.show({
        kind: activity.activity,
        title: `${activity.author} ${activity.text}`,
        description: 'Room activity',
      });
    }
  }
}

function appendChatMessage(message: ChatMessage, playSound = true) {
  const container = room.querySelector<HTMLElement>('[data-chat-messages]');
  if (!container || container.querySelector(`[data-message-id="${CSS.escape(message.id)}"]`)) return;
  container.querySelector('[data-chat-empty]')?.remove();
  const isOwn = session.isHost ? message.sender === 'host' : message.senderId === signaling?.participantId;
  const article = document.createElement('article');
  article.className = `chat-message${isOwn ? ' own' : ''}`;
  article.dataset.messageId = message.id;
  const header = document.createElement('header');
  const author = document.createElement('strong');
  const time = document.createElement('time');
  const body = document.createElement('p');
  author.textContent = isOwn ? 'You' : message.author;
  time.dateTime = new Date(message.sentAt).toISOString();
  time.textContent = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' }).format(message.sentAt);
  body.dataset.chatText = message.text;
  chatEmoteRenderer.render(body, message.text);
  header.append(author, time);
  article.append(header, body);
  container.append(article);
  trimChatEntries(container);
  container.scrollTop = container.scrollHeight;
  if (playSound) {
    playChatSound();
    if (!isOwn) {
      roomNotifications.show({ kind: 'message', title: `${message.author} sent a message`, description: message.text });
      markChatUnread();
    }
  }
}

function rerenderChatEmotes() {
  room.querySelectorAll<HTMLElement>('[data-chat-text]').forEach((body) => {
    chatEmoteRenderer.render(body, body.dataset.chatText || '');
  });
}

function sendChat(form: HTMLFormElement) {
  const input = form.querySelector<HTMLInputElement>('[data-chat-input]');
  if (!input) return;
  const text = input.value.trim().slice(0, 500);
  if (!text) return;
  if (session.isHost) {
    const message = makeChatMessage({ sender: 'host', author: 'Host', text });
    rememberChatEntry(message);
    appendChatEntry(message);
    broadcast(message);
  } else if (viewerControl?.open) {
    viewerControl.send({ type: 'chat', text });
  }
  input.value = '';
}

function trimChatEntries(container: HTMLElement) {
  while (container.querySelectorAll('[data-message-id]').length > 100) container.querySelector('[data-message-id]')?.remove();
}

function setChatEnabled(enabled: boolean) {
  const form = room.querySelector<HTMLFormElement>('[data-chat-form]');
  const input = form?.querySelector<HTMLInputElement>('input');
  const button = form?.querySelector<HTMLButtonElement>('button');
  if (input) input.disabled = !enabled;
  if (button) button.disabled = !enabled;
}

function formatElapsedTime(timestamp: number) {
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (seconds < 60) return 'now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function updateElapsedTimes() {
  document.querySelectorAll<HTMLTimeElement>('[data-elapsed-at]').forEach((time) => {
    const timestamp = Number(time.dataset.elapsedAt);
    if (Number.isFinite(timestamp)) time.textContent = formatElapsedTime(timestamp);
  });
}

function toggleCardNotifications() {
  const enabled = roomNotifications.toggle();
  showToast(enabled ? 'Popup notifications enabled.' : 'Popup notifications muted.');
}

function readChatCollapsed() {
  try { return localStorage.getItem('mise-chat-collapsed') === 'yes'; } catch { return false; }
}

function syncChatCollapsed() {
  room.querySelector('.room-workspace')?.classList.toggle('chat-collapsed', chatCollapsed);
  $('#chat-collapse-button').setAttribute('aria-expanded', String(!chatCollapsed));
  $('#chat-expand-button').setAttribute('aria-expanded', String(!chatCollapsed));
}

function markChatUnread() {
  if (chatCollapsed) $('#chat-expand-button').setAttribute('data-unread', '');
}

function setChatCollapsed(collapsed: boolean) {
  chatCollapsed = collapsed;
  try { localStorage.setItem('mise-chat-collapsed', collapsed ? 'yes' : 'no'); } catch {}
  if (!collapsed) $('#chat-expand-button').removeAttribute('data-unread');
  syncChatCollapsed();
  if (!collapsed) queueMicrotask(() => room.querySelector<HTMLInputElement>('[data-chat-input]')?.focus());
}

function readChatSoundsEnabled() {
  try { return localStorage.getItem('mise-chat-sounds') !== 'off'; } catch { return true; }
}

function syncChatSoundButtons() {
  const action = chatSoundsEnabled ? 'Mute notification sounds' : 'Enable notification sounds';
  const description = chatSoundsEnabled
    ? 'On · A sound plays for new messages and activity.'
    : 'Off · Click to hear new-message and activity sounds.';
  document.querySelectorAll<HTMLButtonElement>('[data-chat-sound-toggle]').forEach((button) => {
    button.setAttribute('aria-pressed', String(chatSoundsEnabled));
    button.setAttribute('aria-label', action);
    const help = button.querySelector<HTMLElement>('[data-chat-sound-description]');
    if (help) help.textContent = description;
  });
}

function toggleChatSounds() {
  chatSoundsEnabled = !chatSoundsEnabled;
  try { localStorage.setItem('mise-chat-sounds', chatSoundsEnabled ? 'on' : 'off'); } catch {}
  syncChatSoundButtons();
  if (chatSoundsEnabled) prepareChatAudio();
}

function prepareChatAudio() {
  if (!chatSoundsEnabled) return;
  try {
    chatAudioContext ||= new AudioContext();
    if (chatAudioContext.state === 'suspended') void chatAudioContext.resume();
  } catch {}
}

function playChatSound() {
  if (!chatSoundsEnabled || !chatAudioContext) return;
  try {
    const context = chatAudioContext;
    const play = () => {
      const now = context.currentTime;
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.frequency.setValueAtTime(620, now);
      oscillator.frequency.exponentialRampToValueAtTime(820, now + 0.09);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.045, now + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);
      oscillator.connect(gain).connect(context.destination);
      oscillator.start(now);
      oscillator.stop(now + 0.16);
    };
    if (context.state === 'suspended') void context.resume().then(play).catch(() => {});
    else play();
  } catch {}
}

function openDropDialog() {
  const dialog = $<HTMLDialogElement>('#drop-dialog');
  renderDropTransfers();
  if (!dialog.open) dialog.showModal();
}

function updateDropAvailability() {
  const connected = drop.availablePeerIds().length;
  const button = $<HTMLButtonElement>('#drop-button');
  button.disabled = session.connection !== 'live' || session.ended || connected === 0;
  button.title = connected ? 'Transfer files' : 'Another participant must join before you can transfer files.';
  $('#drop-peer-count').textContent = connected
    ? `${connected} connected ${connected === 1 ? 'peer' : 'peers'}`
    : 'No peers connected';
}

function shareDroppedFiles(files: Iterable<File>) {
  let offered = 0;
  let recipients = 0;
  try {
    for (const file of files) {
      const result = drop.offer(file);
      offered += 1;
      recipients = result.recipients;
    }
    if (offered) showToast(`${offered === 1 ? 'File' : `${offered} files`} offered to ${recipients} ${recipients === 1 ? 'peer' : 'peers'}.`);
  } catch (error) {
    showToast(errorMessage(error, 'Could not offer the selected file.'), 'error');
  }
}

function handleDropUpdate(update: DropTransferUpdate) {
  const transferKey = dropTransferKey(update);
  const existing = dropTransfers.get(transferKey);
  let downloadUrl = existing?.downloadUrl;
  if (update.blob) {
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    downloadUrl = URL.createObjectURL(update.blob);
  }
  const stored = { ...update, downloadUrl };
  dropTransfers.set(transferKey, stored);
  trimDropTransfers();
  renderDropTransfers();
  renderDropChatTransfer(stored);
  if (update.direction === 'incoming' && update.status === 'offered' && !existing) {
    markChatUnread();
    showToast(`${dropPeerName(update.peerId)} wants to send ${update.name}.`);
  } else if (update.direction === 'incoming' && update.status === 'completed') {
    showToast(`${update.name} is ready to download.`);
  }
}

function renderDropChatTransfer(transfer: DropTransferView) {
  if (transfer.direction !== 'incoming') return;
  const container = room.querySelector<HTMLElement>('[data-chat-messages]');
  if (!container) return;
  const transferKey = dropTransferKey(transfer);
  let card = container.querySelector<HTMLElement>(`[data-chat-file-request="${CSS.escape(transferKey)}"]`);
  if (!card) {
    card = document.createElement('article');
    card.className = 'chat-file-transfer';
    card.dataset.chatFileRequest = transferKey;
    container.querySelector('[data-chat-empty]')?.remove();
    container.append(card);
    while (container.querySelectorAll('[data-chat-file-request]').length > 20) {
      container.querySelector('[data-chat-file-request]')?.remove();
    }
  }
  card.dataset.status = transfer.status;
  card.replaceChildren();

  const heading = document.createElement('div');
  heading.className = 'chat-file-heading';
  const icon = document.createElement('span');
  icon.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h7l4 4v14H7zM14 3v5h5M10 13h5M10 17h5"/></svg>';
  const headingCopy = document.createElement('span');
  const sender = document.createElement('strong');
  sender.textContent = dropPeerName(transfer.peerId);
  const state = document.createElement('small');
  state.textContent = dropChatStatusLabel(transfer);
  headingCopy.append(sender, state);
  heading.append(icon, headingCopy);

  const file = document.createElement('div');
  file.className = 'chat-file-info';
  const name = document.createElement('strong');
  name.textContent = transfer.name;
  name.title = transfer.name;
  const size = document.createElement('span');
  size.textContent = formatDropBytes(transfer.size);
  file.append(name, size);
  card.append(heading, file);

  if (['receiving', 'completed'].includes(transfer.status)) {
    const progress = document.createElement('div');
    progress.className = 'chat-file-progress';
    const bar = document.createElement('i');
    bar.style.setProperty('--drop-progress', dropPercent(transfer));
    progress.append(bar);
    card.append(progress);
  }

  const actions = document.createElement('div');
  actions.className = 'chat-file-actions';
  if (transfer.status === 'offered') {
    actions.append(
      dropAction('Decline', 'chat-file-decline', () => drop.decline(transfer.peerId, transfer.id)),
      dropAction('Accept', 'chat-file-accept', () => drop.accept(transfer.peerId, transfer.id)),
    );
  } else if (transfer.status === 'receiving') {
    actions.append(dropAction('Cancel', 'chat-file-cancel', () => drop.cancel(transfer.peerId, transfer.id)));
  } else if (transfer.status === 'completed' && transfer.downloadUrl) {
    const download = document.createElement('a');
    download.className = 'chat-file-download';
    download.href = transfer.downloadUrl;
    download.download = transfer.name;
    download.textContent = 'Download';
    actions.append(download);
  }
  if (actions.childElementCount) card.append(actions);
  container.scrollTop = container.scrollHeight;
}

function dropChatStatusLabel(transfer: DropTransferView) {
  if (transfer.status === 'offered') return 'wants to send you a file';
  if (transfer.status === 'receiving') return `${dropPercent(transfer)} received`;
  if (transfer.status === 'completed') return 'file ready to download';
  if (transfer.status === 'declined') return 'file declined';
  if (transfer.status === 'cancelled') return 'transfer cancelled';
  return transfer.error || 'transfer failed';
}

function renderDropTransfers() {
  const list = $('#drop-transfer-list');
  list.replaceChildren();
  const transfers = [...dropTransfers.values()].reverse();
  const transferGroups = groupDropTransfers([...dropTransfers.values()]).reverse();
  if (!transferGroups.length) {
    const empty = document.createElement('p');
    empty.className = 'drop-empty';
    empty.textContent = drop.availablePeerIds().length
      ? 'Files you send or receive will appear here.'
      : 'Invite someone to the room to start dropping files.';
    list.append(empty);
  } else {
    for (const transferGroup of transferGroups) list.append(renderDropTransfer(transferGroup));
  }
  const incomingOffers = transfers.filter((transfer) => transfer.direction === 'incoming' && transfer.status === 'offered').length;
  const badge = $('#drop-button-badge');
  badge.hidden = incomingOffers === 0;
  badge.textContent = incomingOffers ? String(incomingOffers) : '';
  updateDropAvailability();
}

function groupDropTransfers(transfers: DropTransferView[]) {
  const groups = new Map<string, DropTransferView[]>();
  for (const transfer of transfers) {
    const groupKey = transfer.direction === 'outgoing'
      ? `outgoing:${transfer.id}`
      : dropTransferKey(transfer);
    const group = groups.get(groupKey) ?? [];
    group.push(transfer);
    groups.set(groupKey, group);
  }
  return [...groups.values()];
}

function renderDropTransfer(transfers: DropTransferView[]) {
  const transfer = transfers[0];
  const article = document.createElement('article');
  article.className = 'drop-transfer';
  article.dataset.status = dropGroupStatus(transfers);

  const icon = document.createElement('span');
  icon.className = 'drop-file-icon';
  icon.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h7l4 4v14H7zM14 3v5h5M10 13h5M10 17h5"/></svg>';

  const main = document.createElement('div');
  main.className = 'drop-transfer-main';
  const copy = document.createElement('div');
  copy.className = 'drop-transfer-copy';
  const name = document.createElement('strong');
  name.textContent = transfer.name;
  name.title = transfer.name;
  const size = document.createElement('span');
  size.textContent = formatDropBytes(transfer.size);
  copy.append(name, size);
  const detail = document.createElement('div');
  detail.className = 'drop-transfer-detail';
  const peer = document.createElement('span');
  peer.textContent = transfer.direction === 'incoming'
    ? `From ${dropPeerName(transfer.peerId)}`
    : transfers.length === 1 ? `To ${dropPeerName(transfer.peerId)}` : `To ${transfers.length} recipients`;
  const status = document.createElement('span');
  status.textContent = dropStatusLabel(transfers);
  detail.append(peer, status);
  main.append(copy, detail);
  if (transfers.some((entry) => ['sending', 'receiving', 'completed'].includes(entry.status))) {
    const progress = document.createElement('div');
    progress.className = 'drop-progress';
    const bar = document.createElement('i');
    const percent = dropGroupPercent(transfers);
    bar.style.setProperty('--drop-progress', `${percent}%`);
    progress.append(bar);
    main.append(progress);
  }

  const actions = document.createElement('div');
  actions.className = 'drop-transfer-actions';
  if (transfer.direction === 'incoming' && transfer.status === 'offered') {
    actions.append(
      dropAction('Decline', 'drop-decline', () => drop.decline(transfer.peerId, transfer.id)),
      dropAction('Accept', 'drop-accept', () => drop.accept(transfer.peerId, transfer.id)),
    );
  } else if (transfer.direction === 'incoming' && transfer.status === 'completed' && transfer.downloadUrl) {
    const download = document.createElement('a');
    download.className = 'drop-download';
    download.href = transfer.downloadUrl;
    download.download = transfer.name;
    download.textContent = 'Download';
    actions.append(download);
  } else if (transfers.some((entry) => ['waiting', 'sending'].includes(entry.status))) {
    actions.append(dropAction('Cancel', 'drop-cancel', () => {
      for (const entry of transfers) {
        if (['waiting', 'sending'].includes(entry.status)) drop.cancel(entry.peerId, entry.id);
      }
    }));
  }

  article.append(icon, main);
  if (actions.childElementCount) article.append(actions);
  return article;
}

function dropAction(label: string, className: string, action: () => unknown) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = label;
  button.addEventListener('click', action);
  return button;
}

function dropStatusLabel(transfers: DropTransferView[]) {
  const transfer = transfers[0];
  if (transfers.length > 1 && transfer.direction === 'outgoing') {
    const count = (status: DropTransferUpdate['status']) => transfers.filter((entry) => entry.status === status).length;
    const completed = count('completed');
    const waiting = count('waiting');
    const declined = count('declined');
    if (count('sending')) return `${Math.floor(dropGroupPercent(transfers))}% total progress`;
    if (waiting) {
      return [completed ? `${completed} sent` : '', `${waiting} awaiting approval`, declined ? `${declined} declined` : '']
        .filter(Boolean)
        .join(' · ');
    }
    if (completed === transfers.length) return `Sent to ${completed} recipients`;
    if (completed) return `Sent to ${completed} of ${transfers.length}`;
    if (declined === transfers.length) return 'Declined by all recipients';
    if (count('error')) return 'One or more transfers failed';
    return 'Cancelled';
  }
  if (transfer.status === 'offered') return 'Needs your approval';
  if (transfer.status === 'waiting') return 'Waiting for approval';
  if (transfer.status === 'sending') return `${dropPercent(transfer)} sent`;
  if (transfer.status === 'receiving') return `${dropPercent(transfer)} received`;
  if (transfer.status === 'completed') return transfer.direction === 'incoming' ? 'Ready to download' : 'Sent';
  if (transfer.status === 'declined') return 'Declined';
  if (transfer.status === 'cancelled') return 'Cancelled';
  return transfer.error || 'Transfer failed';
}

function dropGroupStatus(transfers: DropTransferView[]) {
  if (transfers.some((transfer) => transfer.status === 'sending')) return 'sending';
  if (transfers.some((transfer) => transfer.status === 'receiving')) return 'receiving';
  if (transfers.some((transfer) => transfer.status === 'waiting')) return 'waiting';
  if (transfers.every((transfer) => transfer.status === 'completed')) return 'completed';
  if (transfers.some((transfer) => transfer.status === 'error')) return 'error';
  if (transfers.every((transfer) => transfer.status === 'declined')) return 'declined';
  if (transfers.every((transfer) => transfer.status === 'cancelled')) return 'cancelled';
  return transfers.some((transfer) => transfer.status === 'completed') ? 'completed' : transfers[0].status;
}

function dropGroupPercent(transfers: DropTransferView[]) {
  const total = transfers.reduce((sum, transfer) => sum + transfer.size, 0);
  const transferred = transfers.reduce((sum, transfer) => sum + transfer.transferred, 0);
  return total ? Math.min(100, (transferred / total) * 100) : 100;
}

function dropPercent(transfer: DropTransferUpdate) {
  return `${transfer.size ? Math.floor((transfer.transferred / transfer.size) * 100) : 100}%`;
}

function dropPeerName(peerId: string) {
  return participantNames.get(peerId) || (peerId === session.hostId ? 'Host' : 'Peer');
}

function formatDropBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function dropTransferKey(transfer: Pick<DropTransferUpdate, 'direction' | 'peerId' | 'id'>) {
  return `${transfer.direction}:${transfer.peerId}:${transfer.id}`;
}

function trimDropTransfers() {
  while (dropTransfers.size > 50) {
    const firstKey = dropTransfers.keys().next().value as string | undefined;
    if (!firstKey) break;
    const transfer = dropTransfers.get(firstKey);
    if (transfer?.downloadUrl) URL.revokeObjectURL(transfer.downloadUrl);
    dropTransfers.delete(firstKey);
  }
}

function clearDropTransfers() {
  for (const transfer of dropTransfers.values()) {
    if (transfer.downloadUrl) URL.revokeObjectURL(transfer.downloadUrl);
  }
  dropTransfers.clear();
  room.querySelectorAll('[data-chat-file-request]').forEach((card) => card.remove());
  renderDropTransfers();
}

function endViewer(message: string) {
  if (!session.end()) return;
  stopLocalPresentation();
  disposeConnections();
  setChatEnabled(false);
  $('#stream-button').disabled = true;
  syncRoomStatus(message);
}

async function leaveRoom() {
  if (session.isHost) {
    if (!window.confirm('Close this room for everyone?')) return;
    broadcast({ type: 'room-closed' });
    for (const { control } of hostConnections.values()) control.close();
    hostConnections.clear();
    await signaling?.closeRoom().catch(() => {});
  } else {
    await signaling?.leave().catch(() => {});
  }
  disposeLocalPresentation();
  disposeConnections();
  location.href = appPath();
}

function disposeConnections() {
  toggleConnectivityPanel(false);
  connectivityResults.clear();
  observedConnectionRoutes.clear();
  drop.clear();
  clearDropTransfers();
  stopLocalAudioMix();
  stopLocalMicrophoneCapture();
  viewerControl = undefined;
  signaling?.stop();
  signaling = undefined;
  mesh?.close();
  mesh = undefined;
  peerChannels.clear();
  participantIds.clear();
  participantNames.clear();
  renderParticipantPresence();
  for (const receiver of incomingTextReceivers.values()) receiver.close();
  incomingTextReceivers.clear();
  for (const stream of remoteVideoStreams.values()) {
    for (const track of stream.getTracks()) track.stop();
  }
  remoteVideoStreams.clear();
  for (const audio of remoteAudioElements.values()) audio.srcObject = null;
  remoteAudioElements.clear();
}

let departureStarted = false;

function handlePageDeparture(event?: PageTransitionEvent) {
  if (event?.persisted || departureStarted || !signaling || session.role === 'none') return;
  departureStarted = true;
  signaling.depart();
  mesh?.close();
}

async function copyText(value: string, confirmation: string) {
  try { await navigator.clipboard.writeText(value); }
  catch {
    const input = document.createElement('input');
    input.value = value;
    document.body.append(input);
    input.select();
    document.execCommand('copy');
    input.remove();
  }
  showToast(confirmation);
}

function setShareAudio(enabled: boolean) {
  shareAudioEnabled = enabled;
  document.querySelectorAll<HTMLInputElement>('[data-share-audio]').forEach((input) => { input.checked = enabled; });
}

function setShareAudioControlsDisabled(disabled: boolean) {
  document.querySelectorAll<HTMLInputElement>('[data-share-audio]').forEach((input) => { input.disabled = disabled; });
}

function errorName(error: unknown) {
  return error instanceof Error ? error.name : undefined;
}

function optionalInputValue(selector: string) {
  return document.querySelector<HTMLInputElement>(selector)?.value ?? '';
}

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

$('#share-button').addEventListener('click', startRoom);
$('#stream-button').addEventListener('click', () => localPresentation ? stopLocalPresentation() : startRoomPresentation());
$('#test-stream-button').addEventListener('click', () => void startSyntheticPresentation());
$('#local-audio-button').addEventListener('click', () => void toggleLocalAudio());
$('#local-microphone-button').addEventListener('click', () => void toggleLocalMicrophone());
$('#leave-room-button').addEventListener('click', () => void leaveRoom());
window.addEventListener('pagehide', handlePageDeparture);
window.addEventListener('beforeunload', () => handlePageDeparture());
$('#copy-room-code').addEventListener('click', () => void copyText(session.roomId, 'Room code copied.'));
$('#copy-invite-button').addEventListener('click', () => void copyText(`${location.origin}${appPath(`room/${session.roomId}`)}`, 'Invite link copied.'));
$('#drop-button').addEventListener('click', openDropDialog);
$('#drop-dialog-close').addEventListener('click', () => $<HTMLDialogElement>('#drop-dialog').close());
$('#drop-file-input').addEventListener('change', (event) => {
  const input = event.currentTarget as HTMLInputElement;
  if (input.files) shareDroppedFiles(input.files);
  input.value = '';
});
const dropZone = $('#drop-zone');
for (const eventName of ['dragenter', 'dragover']) {
  dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropZone.classList.add('dragging');
  });
}
for (const eventName of ['dragleave', 'drop']) {
  dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropZone.classList.remove('dragging');
  });
}
dropZone.addEventListener('drop', (event) => {
  const files = (event as DragEvent).dataTransfer?.files;
  if (files?.length) shareDroppedFiles(files);
});
$('#connection-check-button').addEventListener('click', () => toggleConnectivityPanel());
$('#connection-check-close').addEventListener('click', () => toggleConnectivityPanel(false));
$('#connection-check-run').addEventListener('click', () => void runConnectivityChecks());

document.querySelectorAll<HTMLInputElement>('[data-share-audio]').forEach((input) => {
  input.addEventListener('change', () => setShareAudio(input.checked));
});

room.querySelector<HTMLFormElement>('[data-chat-form]')?.addEventListener('submit', (event) => {
  event.preventDefault();
  sendChat(event.currentTarget as HTMLFormElement);
});

syncChatSoundButtons();
document.querySelectorAll('[data-chat-sound-toggle]').forEach((button) => button.addEventListener('click', toggleChatSounds));
roomNotifications.syncButtons();
document.querySelectorAll('[data-card-notification-toggle]').forEach((button) => button.addEventListener('click', toggleCardNotifications));
syncChatCollapsed();
$('#chat-collapse-button').addEventListener('click', () => setChatCollapsed(true));
$('#chat-expand-button').addEventListener('click', () => setChatCollapsed(false));
document.addEventListener('pointerdown', prepareChatAudio, { once: true, passive: true });
document.addEventListener('keydown', prepareChatAudio, { once: true });
setInterval(updateElapsedTimes, 30_000);

if (streamTestMode) $('#test-stream-button').hidden = false;

document.querySelectorAll<HTMLElement>('[data-quality-trigger]').forEach((button) => {
  button.addEventListener('click', () => toggleQualityMenu(button));
});
window.addEventListener('resize', positionQualityMenu);
window.addEventListener('scroll', positionQualityMenu, { passive: true, capture: true });
document.querySelectorAll<HTMLElement>('[data-quality]').forEach((button) => {
  button.addEventListener('click', () => {
    const quality = button.dataset.quality;
    if (quality === 'custom') openCustomQuality();
    else if (quality && quality in qualityPresets) void setQuality(quality as PresetName);
  });
});
$('#apply-custom-quality').addEventListener('click', () => void setQuality('custom', customVideoSettings()));
document.addEventListener('fullscreenchange', updateFullscreenButtons);
document.addEventListener('click', (event) => {
  const target = event.target instanceof Element ? event.target : null;
  if (!target?.closest('[data-quality-trigger]') && !target?.closest('#quality-menu')) closeQualityMenu();
  if (!target?.closest('.connection-check-wrap') && !$('#connection-check-panel').hidden) toggleConnectivityPanel(false);
  if (!target?.closest('.participant-avatar.actionable') && !target?.closest('.participant-menu')) closeParticipantMenu();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !$('#connection-check-panel').hidden) toggleConnectivityPanel(false);
  if (event.key === 'Escape') closeParticipantMenu();
});

$('#join-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const id = normalizeRoomCode($('#room-code').value);
  if (!id) return showToast('Enter a valid room code.', 'error');
  history.replaceState({}, '', appPath(`room/${id}`));
  void joinRoom(id);
});

$('#join-password-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const password = joinPasswordInput.value;
  if (!password) {
    joinPasswordError.textContent = 'Enter the room password to continue.';
    joinPasswordError.hidden = false;
    joinPasswordInput.focus();
    return;
  }
  finishPasswordPrompt(password);
});

$('.password-dialog-close').addEventListener('click', () => finishPasswordPrompt(null));
$('.password-cancel').addEventListener('click', () => finishPasswordPrompt(null));
joinPasswordDialog.addEventListener('cancel', (event) => {
  event.preventDefault();
  finishPasswordPrompt(null);
});
joinPasswordInput.addEventListener('input', () => { joinPasswordError.hidden = true; });
$('#join-password-visibility').addEventListener('click', () => {
  const button = $('#join-password-visibility');
  const visible = joinPasswordInput.type === 'text';
  joinPasswordInput.type = visible ? 'password' : 'text';
  button.setAttribute('aria-pressed', String(!visible));
  button.setAttribute('aria-label', visible ? 'Show password' : 'Hide password');
  $('#join-password-visibility span').textContent = visible ? 'Show' : 'Hide';
  joinPasswordInput.focus();
});

const relativePath = location.pathname.startsWith(appBasePath)
  ? location.pathname.slice(appBasePath.length) || '/'
  : location.pathname;
const routeMatch = relativePath.match(/^\/room\/([a-z0-9-]{6,32})\/?$/i);
if (routeMatch) void joinRoom(routeMatch[1].toLowerCase());
else setScreen('landing');
