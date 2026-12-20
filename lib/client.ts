import fetch from 'node-fetch';
import WebSocket from 'ws';

// Overridable for local testing only.
export const BASE_URL = process.env.CASAMBI_BASE_URL || 'https://door.casambi.com/v1';
const SOCKET_URL = process.env.CASAMBI_SOCKET_URL || 'wss://door.casambi.com/v1/bridge/';

const PING_INTERVAL = 3 * 60 * 1000; // keep-alive ping
const WATCHDOG_TIMEOUT = 10 * 60 * 1000; // no message at all for this long → assume dead socket
const OPEN_TIMEOUT = 15 * 1000; // max wait for "openWireSucceed"
const RECONNECT_MIN = Number(process.env.CASAMBI_RECONNECT_MIN) || 2 * 1000;
const RECONNECT_MAX = 5 * 60 * 1000;
const MAX_FAILED_LOGINS = 3; // after this many failed logins…
const LOGIN_LOCKOUT = Number(process.env.CASAMBI_LOGIN_LOCKOUT) || 15 * 60 * 1000; // …wait this long (protects the Casambi account)
// Never log in more often than this, whatever triggers it (protects against API rate limits).
const MIN_LOGIN_INTERVAL = process.env.CASAMBI_MIN_LOGIN_INTERVAL !== undefined
  ? Number(process.env.CASAMBI_MIN_LOGIN_INTERVAL) : 60 * 1000;

export interface Network {
  id: string;
  mac: string;
  name: string;
  type: string;
  grade: string;
  sessionId: string;
}

export interface NetworkList {
  [id: string]: Network;
}

export interface Device {
  id: number;
  name: string;
  on: boolean;
  online: boolean;
  condition: number;
  activeSceneId: number;
  address: string;
  image: string;
  firmwareVersion: string;
  position: number;
  fixtureId: number;
  groupId: number;
  type: string;
}

interface Devices {
  [id: string]: Device;
}

export interface NetworkState {
  id: string;
  grade: string;
  address: string;
  name: string;
  type: string;
  timezone: string;
  gateway: any;
  units: Devices;
  groups: Array<any>;
  scenes: Array<any>;
  dimLevel: string;
  activeScenes: Array<any>;
}

export interface Scene {
  id: number;
  name: string;
}

export interface UnitChangedHandler {
  (state: any): void;
}

type Logger = (...args: any[]) => void;

/**
 * One WebSocket "wire" per Casambi network, with automatic re-login and
 * reconnect (exponential back-off). Handlers are keyed by network id, so
 * they survive a session refresh.
 */
class NetworkConnection {
  protected socket?: WebSocket;

  protected opened = false;

  protected openWaiters: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];

  protected pingTimer?: NodeJS.Timeout;

  protected watchdogTimer?: NodeJS.Timeout;

  protected openTimer?: NodeJS.Timeout;

  protected reconnectTimer?: NodeJS.Timeout;

  protected reconnectDelay = RECONNECT_MIN;

  protected disposed = false;

  protected connecting = false;

  readonly handlers: Map<number, Set<UnitChangedHandler>> = new Map();

  readonly lastStates: Map<number, any> = new Map();

  constructor(
    protected client: Client,
    readonly networkId: string,
    protected log: Logger,
  ) {}

  get isOpen(): boolean {
    return this.opened && !!this.socket && this.socket.readyState === WebSocket.OPEN;
  }

  /** Resolve once the wire is open (connecting if needed). */
  async ensureOpen(timeout = OPEN_TIMEOUT): Promise<void> {
    if (this.isOpen) return;
    if (!this.socket && !this.connecting) {
      // Don't wait for a pending back-off when someone actually needs the connection.
      if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
      this.connect();
    }

    await new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => { clearTimeout(t); resolve(); },
        reject: (e: Error) => { clearTimeout(t); reject(e); },
      };
      const t = setTimeout(() => {
        this.openWaiters = this.openWaiters.filter((w) => w !== waiter);
        reject(new Error('Casambi: geen verbinding met de gateway (timeout)'));
      }, timeout);
      this.openWaiters.push(waiter);
    });
  }

  send(message: object) {
    if (!this.isOpen) throw new Error('Casambi: verbinding is niet open');
    this.socket!.send(JSON.stringify({ wire: this.client.wire, ...message }));
  }

  dispose() {
    this.disposed = true;
    this.clearTimers();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.rejectWaiters(new Error('Casambi: verbinding gesloten'));
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.on('error', () => {});
      try { this.socket.terminate(); } catch { /* ignore */ }
    }
    this.socket = undefined;
  }

  protected async connect() {
    if (this.disposed || this.connecting || this.socket) return;
    this.connecting = true;

    let network: Network;
    try {
      network = await this.client.getNetwork(this.networkId);
      if (!network) throw new Error(`Netwerk ${this.networkId} niet gevonden voor dit account`);
    } catch (err) {
      this.connecting = false;
      this.log(`[${this.networkId}] login/netwerk ophalen mislukt:`, (err as Error).message);
      this.rejectWaiters(err as Error);
      this.scheduleReconnect();
      return;
    }

    if (this.disposed) { this.connecting = false; return; }

    this.log(`[${this.networkId}] socket openen`);
    const socket = new WebSocket(SOCKET_URL, this.client.apiKey);
    this.socket = socket;
    this.opened = false;

    socket.on('open', () => {
      socket.send(JSON.stringify({
        method: 'open',
        id: network.id,
        session: network.sessionId,
        ref: `homey-${Date.now()}`,
        wire: this.client.wire,
        type: 1, // FRONTEND
      }));
      this.openTimer = setTimeout(() => {
        this.log(`[${this.networkId}] geen openWireSucceed ontvangen, sessie vernieuwen`);
        this.client.invalidateSession();
        socket.terminate();
      }, OPEN_TIMEOUT);
    });

    socket.on('message', (raw: WebSocket.RawData) => {
      this.kickWatchdog();
      let data: any;
      try {
        data = JSON.parse(raw.toString());
      } catch {
        return;
      }
      this.onMessage(data, socket);
    });

    socket.on('error', (err: Error) => {
      // 'close' always follows 'error'; reconnect is handled there.
      this.log(`[${this.networkId}] socket error:`, err.message);
    });

    socket.on('close', (code: number) => {
      this.log(`[${this.networkId}] socket gesloten (code ${code})`);
      this.clearTimers();
      if (this.socket === socket) {
        this.socket = undefined;
        this.opened = false;
      }
      this.connecting = false;
      this.scheduleReconnect();
    });

    this.kickWatchdog();
  }

  protected onMessage(data: any, socket: WebSocket) {
    if ('wireStatus' in data) {
      if (this.openTimer) { clearTimeout(this.openTimer); this.openTimer = undefined; }

      if (data.wireStatus === 'openWireSucceed') {
        this.log(`[${this.networkId}] verbonden`);
        this.opened = true;
        this.connecting = false;
        this.reconnectDelay = RECONNECT_MIN;
        this.startPing();
        const waiters = this.openWaiters;
        this.openWaiters = [];
        waiters.forEach((w) => w.resolve());
      } else if (!this.opened) {
        // e.g. invalidSession / invalidKey: get a fresh session on the next attempt
        this.log(`[${this.networkId}] openen mislukt: ${data.wireStatus}`);
        this.client.invalidateSession();
        socket.close();
      } else {
        this.log(`[${this.networkId}] wireStatus: ${data.wireStatus}`);
      }
      return;
    }

    switch (data.method) {
      case 'unitChanged': {
        if (process.env.DEBUG === '1') this.log('unitChanged', JSON.stringify(data));
        this.lastStates.set(data.id, data);
        const handlers = this.handlers.get(data.id);
        if (handlers) {
          handlers.forEach((h) => {
            try { h(data); } catch (e) { this.log('handler error', e); }
          });
        }
        break;
      }
      case 'networkUpdated':
        // Network composition changed. Like 2.0.17, don't re-login here: that could
        // cause bursts of API requests. Units keep reporting via unitChanged.
        this.log(`[${this.networkId}] netwerk gewijzigd`);
        break;
      default:
        break;
    }
  }

  protected startPing() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (this.isOpen) {
        try { this.send({ method: 'ping' }); } catch { /* ignore */ }
      }
    }, PING_INTERVAL);
  }

  protected kickWatchdog() {
    if (this.watchdogTimer) clearTimeout(this.watchdogTimer);
    this.watchdogTimer = setTimeout(() => {
      this.log(`[${this.networkId}] watchdog: al ${WATCHDOG_TIMEOUT / 60000} min niets ontvangen, opnieuw verbinden`);
      if (this.socket) this.socket.terminate();
    }, WATCHDOG_TIMEOUT);
  }

  protected scheduleReconnect() {
    if (this.disposed || this.reconnectTimer) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX);
    this.log(`[${this.networkId}] opnieuw verbinden over ${Math.round(delay / 1000)}s`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
  }

  protected clearTimers() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.watchdogTimer) clearTimeout(this.watchdogTimer);
    if (this.openTimer) clearTimeout(this.openTimer);
    this.pingTimer = undefined;
    this.watchdogTimer = undefined;
    this.openTimer = undefined;
  }

  protected rejectWaiters(err: Error) {
    const waiters = this.openWaiters;
    this.openWaiters = [];
    waiters.forEach((w) => w.reject(err));
  }
}

export default class Client {
  readonly apiKey: string;

  readonly wire = 1;

  protected username: string;

  protected password: string;

  protected networks?: NetworkList;

  protected loginPromise?: Promise<NetworkList>;

  protected failedLogins = 0;

  protected lastLoginAt = 0;

  protected firstFailedLoginAt = 0;

  protected connections: Map<string, NetworkConnection> = new Map();

  protected log: Logger;

  constructor(apiKey: string, username: string, password: string, log: Logger = console.log) {
    this.apiKey = apiKey;
    this.username = username;
    this.password = password;
    this.log = log;
  }

  protected get headers(): { [key: string]: string } {
    return {
      'Content-Type': 'application/json',
      'X-Casambi-Key': this.apiKey,
    };
  }

  async testCredentials(): Promise<boolean> {
    try {
      this.invalidateSession();
      return !!await this.getNetworks();
    } catch (err) {
      this.log('testCredentials failed:', (err as Error).message);
      return false;
    }
  }

  /** Forget the current session so the next call logs in again. */
  invalidateSession() {
    this.networks = undefined;
  }

  async getNetworks(): Promise<NetworkList> {
    if (this.networks) return this.networks;
    return this.login();
  }

  async getNetwork(networkId: string): Promise<Network> {
    return (await this.getNetworks())[networkId];
  }

  async getNetworkState(networkId: string, retry = true): Promise<NetworkState> {
    const network = await this.getNetwork(networkId);
    if (!network) throw new Error(`Netwerk ${networkId} niet gevonden`);

    const response = await fetch(`${BASE_URL}/networks/${networkId}/state`, {
      method: 'GET',
      headers: { ...this.headers, 'X-Casambi-Session': network.sessionId },
    });

    if (response.status === 401 && retry) {
      this.invalidateSession();
      return this.getNetworkState(networkId, false);
    }

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Apparaten ophalen mislukt (${response.status}): ${body}`);
    }

    return await response.json() as NetworkState;
  }

  addUnitChangedHandler(networkId: string, unitId: number, handler: UnitChangedHandler) {
    const conn = this.getConnection(networkId);
    if (!conn.handlers.has(unitId)) conn.handlers.set(unitId, new Set());
    conn.handlers.get(unitId)!.add(handler);

    // Replay the last known state, if any.
    const last = conn.lastStates.get(unitId);
    if (last) handler(last);

    conn.ensureOpen().catch((err) => this.log(`[${networkId}] nog niet verbonden:`, err.message));
  }

  removeUnitChangedHandler(networkId: string, unitId: number, handler: UnitChangedHandler) {
    const conn = this.connections.get(networkId);
    if (!conn) return;
    const set = conn.handlers.get(unitId);
    if (set) {
      set.delete(handler);
      if (set.size === 0) conn.handlers.delete(unitId);
    }
    if (conn.handlers.size === 0) {
      conn.dispose();
      this.connections.delete(networkId);
    }
  }

  get hasConnections(): boolean {
    return this.connections.size > 0;
  }

  /** Send any control message (controlScene, controlGroup, …) over the network's wire. */
  async sendControl(networkId: string, message: object) {
    const conn = this.getConnection(networkId);
    await conn.ensureOpen();
    this.log('control', JSON.stringify(message));
    conn.send(message);
    // Keep the wire open only while devices use it.
    if (conn.handlers.size === 0) setTimeout(() => this.releaseIdle(networkId), 60 * 1000);
  }

  protected releaseIdle(networkId: string) {
    const conn = this.connections.get(networkId);
    if (conn && conn.handlers.size === 0) {
      conn.dispose();
      this.connections.delete(networkId);
    }
  }

  protected sceneCache: Map<string, { at: number; scenes: Scene[] }> = new Map();

  /** Scenes of a network, cached for 5 minutes to keep API requests low. */
  async getScenes(networkId: string): Promise<Scene[]> {
    const cached = this.sceneCache.get(networkId);
    if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.scenes;
    const state = await this.getNetworkState(networkId);
    const raw: any = state.scenes || [];
    const scenes: Scene[] = (Array.isArray(raw) ? raw : Object.values(raw))
      .filter((sc: any) => sc && typeof sc.id === 'number')
      .map((sc: any) => ({ id: sc.id, name: sc.name || `Scene ${sc.id}` }));
    this.sceneCache.set(networkId, { at: Date.now(), scenes });
    return scenes;
  }

  async updateDeviceState(networkId: string, unitId: number, targetControls: object) {
    const conn = this.getConnection(networkId);
    await conn.ensureOpen();
    this.log('controlUnit', unitId, JSON.stringify(targetControls));
    conn.send({ method: 'controlUnit', id: unitId, targetControls });
  }

  dispose() {
    this.connections.forEach((c) => c.dispose());
    this.connections.clear();
  }

  protected getConnection(networkId: string): NetworkConnection {
    let conn = this.connections.get(networkId);
    if (!conn) {
      conn = new NetworkConnection(this, networkId, this.log);
      this.connections.set(networkId, conn);
    }
    return conn;
  }

  protected login(): Promise<NetworkList> {
    if (!this.loginPromise) {
      this.loginPromise = this.doLogin().finally(() => {
        this.loginPromise = undefined;
      });
    }
    return this.loginPromise;
  }

  protected async doLogin(): Promise<NetworkList> {
    const now = Date.now();
    if (this.failedLogins > 0 && now - this.firstFailedLoginAt >= LOGIN_LOCKOUT) {
      this.failedLogins = 0;
    }
    if (this.failedLogins >= MAX_FAILED_LOGINS) {
      const minutes = Math.ceil((LOGIN_LOCKOUT - (now - this.firstFailedLoginAt)) / 60000);
      throw new Error(`Te veel mislukte inlogpogingen bij Casambi. Probeer het over ${minutes} minuten opnieuw.`);
    }

    const wait = this.lastLoginAt + MIN_LOGIN_INTERVAL - Date.now();
    if (wait > 0) {
      this.log(`volgende login over ${Math.ceil(wait / 1000)}s (rate limit)`);
      await new Promise((r) => setTimeout(r, wait));
    }
    this.lastLoginAt = Date.now();

    const response = await fetch(`${BASE_URL}/networks/session`, {
      method: 'POST',
      body: JSON.stringify({ email: this.username, password: this.password }),
      headers: this.headers,
    });

    if (!response.ok) {
      const body = await response.text();
      if (this.failedLogins === 0) this.firstFailedLoginAt = now;
      this.failedLogins += 1;
      throw new Error(`Inloggen bij Casambi mislukt (${response.status}): ${body}`);
    }

    this.failedLogins = 0;
    this.networks = await response.json() as NetworkList;
    this.log(`ingelogd bij Casambi (${Object.keys(this.networks).length} netwerk(en))`);
    return this.networks;
  }
}
