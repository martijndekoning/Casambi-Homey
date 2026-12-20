import type CasambiApp from './app';

type Ctx = { homey: { app: unknown }; body?: any };

module.exports = {
  async getAccounts({ homey }: Ctx) {
    return (homey.app as CasambiApp).listAccounts();
  },

  async updatePassword({ homey, body }: Ctx) {
    return (homey.app as CasambiApp).updateAccountPassword(String(body?.username || ''), String(body?.password || ''));
  },
};
