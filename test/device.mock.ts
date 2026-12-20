/* Tests the on/off/dim logic of the luminaire device with a fake Homey. Run: npx ts-node test/device.mock.ts */
const Module = require('module');
class FakeDevice {
  caps: any = {}; store: any = {}; sent: number[] = [];
  homey: any; log() {} error() {}
  getCapabilityValue(k: string) { return this.caps[k]; }
  async setCapabilityValue(k: string, v: any) { this.caps[k] = v; }
  hasCapability() { return true; }
  getStoreValue(k: string) { return this.store[k]; }
  async setStoreValue(k: string, v: any) { this.store[k] = v; }
  data: any = { network_id: 'N', id: 1 };
  getData() { return this.data; }
  async addCapability(k: string) { if (!(k in this.caps)) this.caps[k] = null; }
  registerMultipleCapabilityListener() {}
  registerCapabilityListener() {}
  getAvailable() { return true; }
  async setAvailable() {}
}
const origLoad = Module._load;
Module._load = function (req: string, ...rest: any[]) {
  if (req === 'homey') return { Device: FakeDevice, App: class {}, Driver: class {} };
  return origLoad.call(this, req, ...rest);
};
const lumModule = require('../drivers/luminaires/device');
const Lum = lumModule.default || lumModule;

function make(caps: any, store: any = {}, data?: any) {
  const d = new Lum();
  if (data) d.data = data;
  d.caps = caps; d.store = store; d.homey = { __: (k: string) => k };
  d.app = { updateDeviceState: async (_c: any, _n: any, _u: any, s: any) => { d.lastControls = s; if (s.Dimmer) d.sent.push(s.Dimmer.value); } };
  return d;
}
function assert(c: any, msg: string) { if (!c) { console.error('FAIL:', msg); process.exit(1); } console.log('ok -', msg); }

(async () => {
  let d = make({ onoff: false, dim: 0.4 }, { lastDim: 0.4 });
  await d.handleOnOffDim({ onoff: true, dim: 0.1 });
  assert(d.sent.join() === '0.1', 'flow "dim to 10%" on an off lamp (onoff+dim together) → 10%, not 100%');

  d = make({ onoff: false, dim: 0.4 }, { lastDim: 0.4 });
  await d.handleOnOffDim({ dim: 0.1 });
  await d.handleOnOffDim({ onoff: true });
  assert(d.sent.join() === '0.1', 'dim then separate "on" → stays at 10%');

  d = make({ onoff: true, dim: 0.1 }, { lastDim: 0.1 });
  await d.handleOnOffDim({ dim: 0.15 });
  assert(d.sent.join() === '0.15', 'second flow step to 15% → 15%');

  d = make({ onoff: false, dim: 0.3 }, { lastDim: 0.3 });
  await d.handleOnOffDim({ onoff: true });
  assert(d.sent.join() === '0.3', 'tile "on" → last dim level (30%)');

  d = make({ onoff: false, dim: 0.23 }, {});
  await d.handleOnOffDim({ onoff: true });
  assert(d.sent.join() === '0.23', 'no stored level → uses tile dim level');

  d = make({ onoff: true, dim: 0.5 }, { lastDim: 0.5 });
  await d.handleOnOffDim({ onoff: true });
  assert(d.sent.length === 0, '"on" for a lamp that is already on → nothing sent');

  assert(Lum.readLevel({ dimLevel: 0.54, controls: [{ type: 'Dimmer', value: 0 }, { type: 'White', value: 1 }] }) === 0,
    'RGBW unit: Dimmer control (off) wins over stale dimLevel');
  assert(Lum.readLevel({ dimLevel: 0.24 }) === 0.24, 'no controls → dimLevel');

  d = make({ onoff: true, dim: 0.54 });
  d.getAvailable = () => true;
  await d.updateState({ online: true, dimLevel: 0.54, controls: [{ type: 'Dimmer', value: 0 }] });
  assert(d.caps.onoff === false, 'RGBW unit turned off in Casambi → tile shows off');

  d = make({ onoff: true, dim: 0.5 });
  await d.updateState({ online: true, controls: [
    { type: 'Dimmer', value: 0.3 },
    { type: 'Color', hue: 0.6, sat: 0.8, rgb: 'rgb(1,2,3)' },
    { type: 'White', value: 0.25 },
  ] });
  assert(d.caps.light_hue === 0.6 && d.caps.light_saturation === 0.8, 'RGBW unit gets hue/saturation capabilities with values');
  assert(d.caps.casambi_white === 25, 'RGBW unit gets white channel (25%)');
  assert(d.caps.dim === 0.3 && d.caps.onoff === true, 'dim level from Dimmer control');

  d = make({ onoff: true, dim: 0.5 });
  await d.updateState({ online: true, controls: [[{ type: 'Dimmer', value: 0.7 }]] });
  assert(d.caps.dim === 0.7 && !('light_hue' in d.caps), 'nested controls (REST format) + plain lamp gets no colour');

  d = make({ onoff: true, dim: 0.5, casambi_white: 0 });
  await d.setWhite(0.4);
  assert(JSON.stringify(d.lastControls) === '{"White":{"value":0.4}}', 'white channel command');

  d = make({ onoff: true, dim: 0.5 }, { lastDim: 0.5 });
  await d.handleOnOffDim({ onoff: false });
  assert(d.sent.join() === '0', '"off" → 0');

  // --- Relays (e.g. Ligaair REL 240): OnOff control, no Dimmer ---
  d = make({ onoff: false, dim: 0 });
  await d.updateState({ online: true, dimLevel: 0, controls: [{ type: 'OnOff', name: 'onoff0', value: 0 }] });
  assert(d.store.mode === 'onoff', 'relay paired with an older version is recognised from its state');
  await d.handleOnOffDim({ onoff: true });
  assert(JSON.stringify(d.lastControls) === '{"OnOff":{"value":1}}', 'relay "on" → OnOff 1 (not Dimmer)');
  await d.handleOnOffDim({ onoff: false });
  assert(JSON.stringify(d.lastControls) === '{"OnOff":{"value":0}}', 'relay "off" → OnOff 0');
  await d.handleOnOffDim({ dim: 0.5 });
  assert(JSON.stringify(d.lastControls) === '{"OnOff":{"value":1}}', 'relay dim > 0 → on');
  await d.updateState({ online: true, controls: [{ type: 'OnOff', value: 1 }] });
  assert(d.caps.onoff === true, 'relay switched on in Casambi → tile on');
  await d.updateState({ online: true, controls: [{ type: 'OnOff', value: false }] });
  assert(d.caps.onoff === false, 'relay switched off in Casambi → tile off');

  d = make({ onoff: false }, {}, { network_id: 'N', id: 2, relay: true });
  d.hasCapability = (k: string) => k in d.caps;
  await d.handleOnOffDim({ onoff: true });
  assert(JSON.stringify(d.lastControls) === '{"OnOff":{"value":1}}', 'newly paired relay (no dim capability) → OnOff');
  await d.updateState({ online: true, controls: [{ type: 'OnOff', value: 1 }] });
  assert(d.caps.onoff === true && !('dim' in d.caps), 'relay without dim capability updates only on/off');

  // --- Multi-channel unit (CBU-PWM4 in 4-channel mode) ---
  const fourCh = { online: true, dimLevel: 0.9, controls: [
    { type: 'Dimmer', name: 'dimmer0', value: 0.9 }, { type: 'Dimmer', name: 'dimmer1', value: 0 },
    { type: 'Dimmer', name: 'dimmer2', value: 0.25 }, { type: 'Dimmer', name: 'dimmer3', value: 1 }] };
  d = make({ onoff: true, dim: 0.5 }, {}, { network_id: 'N', id: 3, channel: 2 });
  await d.handleOnOffDim({ dim: 0.4 });
  assert(JSON.stringify(d.lastControls) === '{"dimmer2":{"value":0.4}}', 'channel 3 → command for dimmer2 only');
  await d.updateState(fourCh);
  assert(d.caps.dim === 0.25 && d.caps.onoff === true, 'channel 3 reads its own level (25%)');
  d = make({ onoff: true, dim: 0.5 }, {}, { network_id: 'N', id: 3, channel: 1 });
  await d.updateState(fourCh);
  assert(d.caps.onoff === false, 'channel 2 off while other channels are on → tile off');
  d = make({ onoff: true, dim: 0.5 });
  await d.updateState(fourCh);
  assert(d.caps.dim === 0.9 && d.store.mode === 'dimmer', 'older whole-unit device keeps using channel 1');

  // --- Pairing ---
  const drvModule = require('../drivers/luminaires/driver');
  const Drv = drvModule.default || drvModule;
  const list = Drv.devicesFor({ units: {
    1: { id: 1, name: 'Lamp', type: 'Luminaire', controls: [[{ type: 'Dimmer', name: 'dimmer0', value: 0 }]] },
    2: { id: 2, name: 'REL', type: 'Luminaire', controls: [[{ type: 'OnOff', name: 'onoff0', value: 0 }]] },
    3: { id: 3, name: 'Strip', type: 'Luminaire', controls: [fourCh.controls] },
    4: { id: 4, name: 'Sensor', type: 'Sensor', controls: [[{ type: 'Lux', value: 2 }]] },
    5: { id: 5, name: 'Old', type: 'Luminaire' },
    6: { id: 6, name: 'Button', type: 'Switch' },
    7: { id: 7, name: 'Relay2', type: 'Driver', controls: [{ type: 'OnOff', value: 1 }] },
  } } as any, 'N', { username: 'u', password: 'p' }, (k: string, t: any) => `${t.name} ch${t.channel}`);
  const names = list.map((x: any) => `${x.name}:${x.class}:${x.capabilities.join('+')}`).join(', ');
  assert(names === 'Lamp:light:onoff+dim, REL:socket:onoff, Strip ch1:light:onoff+dim, Strip ch2:light:onoff+dim, Strip ch3:light:onoff+dim, Strip ch4:light:onoff+dim, Old:light:onoff+dim, Relay2:socket:onoff',
    'pairing: lamps, relays as switch, 4 channels separately; sensors and buttons skipped (' + names + ')');
  assert(list.find((x: any) => x.name === 'Strip ch3').data.channel === 2 && list.find((x: any) => x.name === 'REL').data.relay === true, 'pairing data holds channel / relay');
})();
