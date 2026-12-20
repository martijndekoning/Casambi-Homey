import * as crypto from 'crypto';
import Homey from 'homey';
import Client, { UnitChangedHandler } from './lib/client';
import type LuminaireDevice from './drivers/luminaires/device';

// Start debugger
if (process.env.DEBUG === '1') {
  require('inspector').open(9229, '0.0.0.0', false);
}

export interface Credentials {
  username: string;
  password: string;
}

interface Account extends Credentials {
  networks: Set<string>;
  devices: LuminaireDevice[];
}

interface SceneArg {
  name: string;
  description?: string;
  id: number;
  networkId: string;
  username: string;
}

export default class CasambiApp extends Homey.App {
  protected clients: { [key: string]: Client } = {};

  async onInit() {
    this.log('Casambi is running...');

    const sceneCard = this.homey.flow.getActionCard('activate_scene');
    sceneCard.registerArgumentAutocompleteListener('scene', async (query: string) => this.searchScenes(query));
    sceneCard.registerRunListener(async (args: { scene: SceneArg; level: number }) => {
      const account = this.getAccounts().get(args.scene.username);
      if (!account) throw new Error(this.homey.__('errors.account_not_found'));
      await this.getClient(account).sendControl(args.scene.networkId, {
        method: 'controlScene',
        id: args.scene.id,
        level: Math.max(0, Math.min(1, args.level)),
      });
    });
  }

  async onUninit() {
    Object.values(this.clients).forEach((c) => c.dispose());
    this.clients = {};
  }

  protected clientKey({ username, password }: Credentials): string {
    return crypto.createHash('sha256').update(`${username}\n${password}`).digest('hex');
  }

  getClient(credentials: Credentials): Client {
    const key = this.clientKey(credentials);
    if (!(key in this.clients)) {
      this.clients[key] = new Client(
        Homey.env.API_KEY,
        credentials.username,
        credentials.password,
        (...args: any[]) => this.log(...args),
      );
    }
    return this.clients[key];
  }

  async updateDeviceState(credentials: Credentials, networkId: string, unitId: number, state: object) {
    await this.getClient(credentials).updateDeviceState(networkId, unitId, state);
  }

  connectDevice(credentials: Credentials, networkId: string, unitId: number, handler: UnitChangedHandler) {
    this.getClient(credentials).addUnitChangedHandler(networkId, unitId, handler);
  }

  disconnectDevice(credentials: Credentials, networkId: string, unitId: number, handler: UnitChangedHandler) {
    const key = this.clientKey(credentials);
    const client = this.clients[key];
    if (!client) return;
    client.removeUnitChangedHandler(networkId, unitId, handler);
    if (!client.hasConnections) {
      client.dispose();
      delete this.clients[key];
    }
  }

  protected getDevices(): LuminaireDevice[] {
    return this.homey.drivers.getDriver('luminaires').getDevices() as unknown as LuminaireDevice[];
  }

  /** Casambi accounts in use, derived from the paired devices (one entry per e-mail address). */
  getAccounts(): Map<string, Account> {
    const accounts = new Map<string, Account>();
    for (const device of this.getDevices()) {
      const { username, password } = device.getSettings();
      if (!username) continue;
      let account = accounts.get(username);
      if (!account) {
        account = { username, password, networks: new Set(), devices: [] };
        accounts.set(username, account);
      }
      account.networks.add(device.network);
      account.devices.push(device);
    }
    return accounts;
  }

  protected async searchScenes(query: string): Promise<SceneArg[]> {
    const results: SceneArg[] = [];
    const accounts = [...this.getAccounts().values()];
    for (const account of accounts) {
      const client = this.getClient(account);
      for (const networkId of account.networks) {
        let networkName = networkId;
        try {
          const network = await client.getNetwork(networkId);
          if (network?.name) networkName = network.name;
          const scenes = await client.getScenes(networkId);
          for (const scene of scenes) {
            results.push({
              name: scene.name,
              description: accounts.length > 1 || account.networks.size > 1 ? networkName : undefined,
              id: scene.id,
              networkId,
              username: account.username,
            });
          }
        } catch (err) {
          this.error('scenes ophalen mislukt', (err as Error).message);
        }
      }
    }
    const q = (query || '').toLowerCase();
    return results
      .filter((r) => r.name.toLowerCase().includes(q))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** For the settings page: accounts without passwords. */
  listAccounts() {
    return [...this.getAccounts().values()].map((a) => ({
      username: a.username,
      devices: a.devices.length,
      networks: a.networks.size,
    }));
  }

  /**
   * Change the password of one Casambi account for all its devices at once.
   * The new password is checked with Casambi first.
   */
  async updateAccountPassword(username: string, password: string): Promise<{ devices: number }> {
    if (!username || !password) throw new Error(this.homey.__('errors.missing_fields'));
    const account = this.getAccounts().get(username);
    if (!account) throw new Error(this.homey.__('errors.account_not_found'));

    const test = new Client(Homey.env.API_KEY, username, password, (...args: any[]) => this.log(...args));
    if (!await test.testCredentials()) throw new Error(this.homey.__('errors.login_failed'));
    test.dispose();

    for (const device of account.devices) {
      await device.setSettings({ password });
      device.applyCredentials({ username, password });
    }
    this.log(`wachtwoord bijgewerkt voor ${account.devices.length} lamp(en)`);
    return { devices: account.devices.length };
  }
}

module.exports = CasambiApp;
