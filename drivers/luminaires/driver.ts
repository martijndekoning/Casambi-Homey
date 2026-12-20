import Homey from 'homey';
import PairSession from 'homey/lib/PairSession';
import Client, { NetworkList, NetworkState } from '../../lib/client';
import LuminaireDevice from './device';

export default class LuminaireDriver extends Homey.Driver {
  /**
   * onInit is called when the driver is initialized.
   */
  async onInit() {
    this.log('Casambi-LuminaireDriver has been initialized');

    this.homey.flow.getActionCard('set_white')
      .registerRunListener(async (args: { device: LuminaireDevice; level: number }) => {
        await args.device.setWhite(args.level / 100);
      });
  }

  async onPair(session: PairSession) {
    let username = '';
    let password = '';
    let networkId = '';

    let client: Client;

    session.setHandler('login', async (data: { username: string, password: string }) => {
      username = data.username;
      password = data.password;

      client = new Client(Homey.env.API_KEY, username, password);

      // return true to continue adding the device if the login succeeded
      // return false to indicate to the user the login attempt failed
      // thrown errors will also be shown to the user
      return client.testCredentials();
    });

    session.setHandler('list_networks', async () => client.getNetworks().then((networks: NetworkList) => Object.values(Object.fromEntries(
      Object.entries(networks).map(([key, driver]) => [key, {
        ...driver,
        iconObj: { url: '/app/com.synplyworks.casambi/assets/network.svg' },
      }]),
    ))));

    session.setHandler('select_network_selection', async (data: NetworkList) => {
      networkId = data[0].id;
      this.log('select_network_selection ', networkId, data);

      return client.getNetworks()
        .then((networks: NetworkList) => Object.keys(networks).includes(networkId));
    });

    session.setHandler('list_devices', async () => {
      await client.getNetworks();
      const state: NetworkState = await client.getNetworkState(networkId);
      return LuminaireDriver.devicesFor(state, networkId, { username, password }, (key, tokens) => this.homey.__(key, tokens));
    });
  }

  /**
   * Which Homey devices a Casambi network offers:
   * - a lamp (unit with one Dimmer, or a Luminaire without controls) → light with on/off + dim;
   * - a unit with several Dimmer outputs (e.g. CBU-PWM4 in 4-channel mode) → one light per channel;
   * - a unit with only an OnOff control (relay, e.g. Ligaair REL 240) → on/off switch.
   * Sensors and buttons (no Dimmer/OnOff) are skipped.
   */
  static devicesFor(state: NetworkState, networkId: string, settings: { username: string; password: string },
    translate: (key: string, tokens?: object) => string) {
    const result: object[] = [];
    for (const unit of Object.values(state.units ?? {}) as any[]) {
      const controls = LuminaireDevice.controlsOf(unit);
      const dimmers = LuminaireDevice.dimmersOf(controls);
      const onoff = LuminaireDevice.onOffOf(controls);
      const base = { network_id: networkId, id: unit.id, address: unit.address };

      if (dimmers.length > 1) {
        dimmers.forEach((d: any, i: number) => {
          const m = /^dimmer(\d+)$/.exec(d.name ?? '');
          const channel = m ? Number(m[1]) : i;
          result.push({
            name: translate('pair.channel', { name: unit.name, channel: channel + 1 }),
            data: { ...base, channel },
            settings,
            capabilities: ['onoff', 'dim'],
            class: 'light',
          });
        });
      } else if (dimmers.length === 1 || (!onoff && unit.type === 'Luminaire')) {
        result.push({ name: unit.name, data: base, settings, capabilities: ['onoff', 'dim'], class: 'light' });
      } else if (onoff) {
        result.push({ name: unit.name, data: { ...base, relay: true }, settings, capabilities: ['onoff'], class: 'socket' });
      }
    }
    return result;
  }
}

module.exports = LuminaireDriver;
