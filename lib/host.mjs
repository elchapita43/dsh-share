import { Sync } from './sync.mjs';
import { listen, send, tailnet } from './peer.mjs';

export const name = 'dshshare';
export const inject = ['profileContext', 'webServer'];

async function action(req) {
  let text = '';
  req.setEncoding('utf8');
  for await (const part of req) {
    text += part;
    if (text.length > 8192) throw new Error('Request too large');
  }
  return JSON.parse(text);
}

export function start(profile, net = tailnet) {
  const engine = new Sync(profile.dir, { net, packageManager: profile.packageManager });
  let timer,
    server,
    address,
    closing = false,
    problem = null,
    connecting;
  async function connect() {
    try {
      const { self } = await net();
      if (address === self.ip && server?.listening) {
        problem = null;
        return;
      }
      server?.close();
      server = await listen(
        net,
        () => engine.share(),
        (n, h) => engine.share(n, h),
        (id, name, hash) => engine.receive(id, name, hash),
      );
      address = self.ip;
      if (closing) server.close();
      server.on('error', (err) => {
        problem = err.message;
        server.close();
      });
      problem = null;
    } catch (err) {
      server?.close();
      problem = 'Sharing paused. ' + err.message;
    }
  }
  function schedule() {
    clearTimeout(timer);
    if (closing || !engine.state.interval) return;
    // DSH's schedule service creates agent turns. This timer only runs a local sync.
    timer = setTimeout(tick, engine.state.interval * 60000);
    timer.unref();
  }
  async function perform(input) {
    if (!connecting)
      connecting = connect().finally(() => {
        connecting = null;
      });
    await connecting;
    try {
      return await engine.act(input);
    } finally {
      if (input.type === 'sync' || input.type === 'interval') schedule();
    }
  }
  async function tick() {
    try {
      await perform({ type: 'sync' });
    } catch (err) {
      problem = err.message;
    }
  }
  const ready = engine.state.interval
    ? tick()
    : perform({ type: 'refresh' }).catch((err) => {
        problem = err.message;
      });
  return {
    ready,
    async handle(req, res) {
      // The plugin tab is served by the local Host. Do not route these controls over the peer socket.
      if (
        !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
        req.headers['x-dshshare-ui'] !== '1' ||
        (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') ||
        (req.headers.origin &&
          !['http://' + req.headers.host, 'https://' + req.headers.host].includes(req.headers.origin))
      )
        return send(res, 403, { error: 'Open dshshare on this machine.' });
      try {
        let result;
        if (req.method === 'POST') result = await perform(await action(req));
        else if (req.method !== 'GET') return send(res, 405, {});
        send(res, 200, { ...(result ?? engine.view()), problem });
      } catch (error) {
        send(res, 400, { error: error.message });
      }
    },
    close() {
      closing = engine.closed = true;
      clearTimeout(timer);
      server?.close();
      server?.closeAllConnections?.();
    },
  };
}

export function apply(ctx) {
  ctx.effect(() => {
    const host = start(ctx.profileContext);
    const off = ctx.webServer.register({
      kind: 'exact',
      path: '/plugins/dshshare/state',
      handler: (req, res) => void host.handle(req, res),
    });
    return () => {
      off();
      host.close();
    };
  }, 'dshshare: peer, local UI and timer');
}
