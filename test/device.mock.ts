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
  getData() { return { network_id: 'N', id: 1 }; }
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

function make(caps: any, store: any = {}) {
  const d = new Lum();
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
})();
