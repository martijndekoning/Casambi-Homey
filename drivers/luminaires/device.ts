import Homey from 'homey';
import type CasambiApp from '../../app';

interface Credentials {
  username: string;
  password: string;
}

export default class LuminaireDevice extends Homey.Device {
  protected app!: CasambiApp;

  protected credentials!: Credentials;

  protected colorListenersRegistered = false;

  protected whiteListenerRegistered = false;

  protected onUnitChanged = (state: any) => {
    this.updateState(state).catch((err) => this.error('updateState failed', err));
  };

  async onInit() {
    this.app = this.homey.app as unknown as CasambiApp;
    this.credentials = this.readCredentials(this.getSettings());

    this.registerMultipleCapabilityListener(['onoff', 'dim'], async (values: { onoff?: boolean; dim?: number }) => {
      await this.handleOnOffDim(values);
    }, 300);
    this.registerColorListeners();

    this.connect();
    this.log('LuminaireDevice has been initialized');
  }

  async onUninit() {
    this.disconnect();
  }

  async onDeleted() {
    this.disconnect();
    this.log('LuminaireDevice has been deleted');
  }

  async onSettings({ newSettings, changedKeys }: {
    oldSettings: { [key: string]: any };
    newSettings: { [key: string]: any };
    changedKeys: string[];
  }): Promise<string | void> {
    if (changedKeys.includes('username') || changedKeys.includes('password')) {
      this.applyCredentials(this.readCredentials(newSettings));
    }
  }

  /** Reconnect with new credentials (used by the app's central account settings). */
  applyCredentials(credentials: Credentials) {
    this.disconnect();
    this.credentials = credentials;
    this.connect();
  }

  get username(): string {
    return this.credentials.username;
  }

  get network(): string {
    return this.getData().network_id;
  }

  protected readCredentials(settings: { [key: string]: any }): Credentials {
    return { username: settings.username, password: settings.password };
  }

  protected get networkId(): string {
    return this.getData().network_id;
  }

  protected get unitId(): number {
    return this.getData().id;
  }

  protected connect() {
    this.app.connectDevice(this.credentials, this.networkId, this.unitId, this.onUnitChanged);
  }

  protected disconnect() {
    this.app.disconnectDevice(this.credentials, this.networkId, this.unitId, this.onUnitChanged);
  }

  protected async sendControls(targetControls: object) {
    await this.app.updateDeviceState(this.credentials, this.networkId, this.unitId, targetControls);
  }

  /** Output channel of a multi-channel unit (e.g. CBU-PWM4 in 4-channel mode); undefined for whole units. */
  protected get channel(): number | undefined {
    const { channel } = this.getData();
    return typeof channel === 'number' ? channel : undefined;
  }

  /**
   * How the unit is switched: 'dimmer' (normal lamps) or 'onoff' (relays such as the
   * Ligaair REL 240, which have an OnOff control and no Dimmer). Learned from the unit's
   * own state, so devices paired with an older version start working without re-pairing.
   */
  protected get mode(): 'dimmer' | 'onoff' {
    const stored = this.getStoreValue('mode');
    if (stored === 'dimmer' || stored === 'onoff') return stored;
    return this.getData().relay ? 'onoff' : 'dimmer';
  }

  /** The command that sets this device to a level between 0 and 1. */
  levelControls(value: number): object {
    const v = Math.max(0, Math.min(1, value));
    const ch = this.channel;
    if (ch !== undefined) return { [`dimmer${ch}`]: { value: v } };
    if (this.mode === 'onoff') return { OnOff: { value: v > 0 ? 1 : 0 } };
    return { Dimmer: { value: v } };
  }

  protected async setDimmer(value: number) {
    await this.app.updateDeviceState(this.credentials, this.networkId, this.unitId, this.levelControls(value));
  }

  protected async handleOnOffDim({ onoff, dim }: { onoff?: boolean; dim?: number }) {
    if (typeof dim === 'number') {
      // Explicit dim level wins; dim 0 means off.
      if (dim > 0) await this.setStoreValue('lastDim', dim);
      if (onoff === false) {
        await this.setDimmer(0);
      } else {
        await this.setDimmer(dim);
        if (this.hasCapability('onoff')) await this.setCapabilityValue('onoff', dim > 0).catch(this.error);
      }
      return;
    }

    if (onoff === false) {
      await this.setDimmer(0);
    } else if (onoff === true) {
      // Already on (e.g. Homey Portal sends "on" while turning the ring): keep the current level.
      // The capability still holds the previous value while this listener runs.
      if (this.getCapabilityValue('onoff') === true) return;
      // Restore the last known dim level instead of jumping to 100%.
      const lastDim = this.getStoreValue('lastDim');
      const tileDim = this.hasCapability('dim') ? this.getCapabilityValue('dim') : null;
      let level = 1;
      if (typeof lastDim === 'number' && lastDim > 0) level = lastDim;
      else if (typeof tileDim === 'number' && tileDim > 0) level = tileDim; // e.g. after an app update

      await this.setDimmer(level);
      if (this.hasCapability('dim')) await this.setCapabilityValue('dim', level).catch(this.error);
    }
  }

  /** Flat list of a unit's controls (REST nests them in an extra array, the socket does not). */
  static controlsOf(state: any): any[] {
    if (!Array.isArray(state.controls)) return [];
    return (state.controls as any[]).flat().filter((c) => c && typeof c === 'object');
  }

  /**
   * The real brightness is the value of the unit's Dimmer control. The top-level
   * `dimLevel` matches it for simple lamps, but not for e.g. RGBW units (CBU-PWM4),
   * where it can stay at an old value while the lamp is off.
   */
  static readLevel(state: any, channel?: number): number | undefined {
    const controls = LuminaireDevice.controlsOf(state);
    const dimmers = LuminaireDevice.dimmersOf(controls);
    if (channel !== undefined) {
      const c = dimmers.find((d) => d.name === `dimmer${channel}`) ?? dimmers[channel];
      return c ? c.value : undefined;
    }
    if (dimmers.length) return (dimmers.find((d) => d.name === 'dimmer0') ?? dimmers[0]).value;
    const onoff = LuminaireDevice.onOffOf(controls);
    if (onoff) return LuminaireDevice.onOffValue(onoff) ? 1 : 0;
    return typeof state.dimLevel === 'number' ? state.dimLevel : undefined;
  }

  static dimmersOf(controls: any[]): any[] {
    return controls.filter((c) => c.type === 'Dimmer' && typeof c.value === 'number');
  }

  static onOffOf(controls: any[]): any | undefined {
    return controls.find((c) => c.type === 'OnOff' && c.value !== undefined);
  }

  static onOffValue(control: any): boolean {
    const v = control.value;
    return v === true || (typeof v === 'number' && v > 0) || v === 'on' || v === '1';
  }

  /** Register listeners for colour / white once the device has those capabilities. */
  protected registerColorListeners() {
    if (!this.colorListenersRegistered && this.hasCapability('light_hue') && this.hasCapability('light_saturation')) {
      this.colorListenersRegistered = true;
      this.registerMultipleCapabilityListener(['light_hue', 'light_saturation'], async (values: { light_hue?: number; light_saturation?: number }) => {
        const hue = values.light_hue ?? this.getCapabilityValue('light_hue') ?? 0;
        const sat = values.light_saturation ?? this.getCapabilityValue('light_saturation') ?? 1;
        await this.sendControls({ RGB: { hue, sat }, Colorsource: { source: 'RGB' } });
      }, 300);
    }
    if (!this.whiteListenerRegistered && this.hasCapability('casambi_white')) {
      this.whiteListenerRegistered = true;
      this.registerCapabilityListener('casambi_white', async (value: number) => {
        await this.setWhite(value / 100);
      });
    }
  }

  async setWhite(level: number) {
    await this.sendControls({ White: { value: Math.max(0, Math.min(1, level)) } });
  }

  /** Add colour / white capabilities when the unit reports it supports them. */
  protected async syncCapabilities(controls: any[]) {
    const hasColor = controls.some((c) => c.type === 'Color' && typeof c.hue === 'number');
    const hasWhite = controls.some((c) => c.type === 'White' && typeof c.value === 'number');
    let added = false;
    if (hasColor) {
      for (const cap of ['light_hue', 'light_saturation']) {
        if (!this.hasCapability(cap)) { await this.addCapability(cap).catch(this.error); added = true; }
      }
    }
    if (hasWhite && !this.hasCapability('casambi_white')) {
      await this.addCapability('casambi_white').catch(this.error);
      added = true;
    }
    if (added) this.registerColorListeners();
  }

  async updateState(state: any) {
    if (state.online === false) {
      await this.setUnavailable(this.homey.__('device.offline')).catch(this.error);
      return;
    }
    if (!this.getAvailable()) await this.setAvailable().catch(this.error);

    const controls = LuminaireDevice.controlsOf(state);
    const ch = this.channel;
    if (ch === undefined) {
      const mode = LuminaireDevice.dimmersOf(controls).length ? 'dimmer'
        : LuminaireDevice.onOffOf(controls) ? 'onoff' : undefined;
      if (mode && mode !== this.getStoreValue('mode')) {
        await this.setStoreValue('mode', mode).catch(this.error);
        this.log('switching mode:', mode);
      }
      await this.syncCapabilities(controls);
    }

    const color = controls.find((c) => c.type === 'Color' && typeof c.hue === 'number');
    if (color && this.hasCapability('light_hue')) {
      await this.setCapabilityValue('light_hue', color.hue).catch(this.error);
      if (typeof color.sat === 'number') await this.setCapabilityValue('light_saturation', color.sat).catch(this.error);
    }
    const white = controls.find((c) => c.type === 'White' && typeof c.value === 'number');
    if (white && this.hasCapability('casambi_white')) {
      await this.setCapabilityValue('casambi_white', Math.round(white.value * 100)).catch(this.error);
    }

    const level = LuminaireDevice.readLevel(state, ch);
    if (level === undefined) return;

    await this.setCapabilityValue('onoff', level > 0).catch(this.error);
    if (level > 0) {
      if (this.hasCapability('dim')) await this.setCapabilityValue('dim', level).catch(this.error);
      await this.setStoreValue('lastDim', level).catch(this.error);
    }
  }
}

module.exports = LuminaireDevice;
