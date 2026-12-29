window.__ModuleLoader__.load({
  id: 'dshshare',
  factory(require) {
    const { createElement: h, useState, useEffect, useRef } = require('react');
    const css = `
    .dss {color:inherit;font:inherit;overflow:auto;min-height:0;height:100%;width:100%;container-type:inline-size}
    .dss main {max-width:900px;margin:auto;padding:18px 24px 48px;font-size:14px;line-height:1.5}
    .dss header,.dss .line,.dss .actions {display:flex;align-items:center;gap:10px;flex-wrap:wrap}
    .dss header,.dss .line {justify-content:space-between}
    .dss h2 {font-size:19px;font-weight:600;letter-spacing:-.4px;margin:0}
    .dss h3 {font-size:14px;font-weight:600;margin:24px 0 6px}
    .dss p {margin:4px 0 10px}
    .dss small {display:block;font-size:12px;opacity:.74}
    .dss button,.dss select {border:1px solid color-mix(in srgb,currentColor 20%,transparent);background:transparent;border-radius:8px;color:inherit;font:inherit;font-size:13px;cursor:pointer;min-height:32px;padding:5px 10px}
    .dss button:hover,.dss select:hover {background:color-mix(in srgb,currentColor 7%,transparent)}
    .dss button:disabled {opacity:.48;cursor:default}
    .dss .primary,.dss .primary:hover {color:white;background:#245be1;border-color:#245be1}
    .dss button[aria-pressed=true] {color:light-dark(#2047b7,#b8d1ff);background:#5188ff21}
    .dss .item {border-top:1px solid color-mix(in srgb,currentColor 13%,transparent);padding:13px 0;overflow-wrap:anywhere}
    .dss .notice {border-left:3px solid #d79831;padding:6px 12px;margin:12px 0;background:#de9a1710;white-space:pre-wrap;overflow-wrap:anywhere}
    .dss .copies {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,210px),1fr));gap:10px}
    .dss .copies button {text-align:left;padding:10px;white-space:normal}
    .dss code {font-size:12px}
    .dss strong {font-weight:550}
    .dss .switcher {display:flex;align-items:center;gap:3px;padding:3px;background:color-mix(in srgb,currentColor 6%,transparent);border-radius:10px;width:fit-content;margin:20px 0 16px}
    .dss .switcher button {border:none;background:none;color:inherit;font-weight:500}
    .dss .switcher button[aria-pressed=true] {background:light-dark(white,#383838);box-shadow:0 1px 4px #0002}
    .dss .panel {margin:10px 0 3px;padding:14px 16px;background:color-mix(in srgb,currentColor 4%,transparent);border-radius:10px}
    .dss .panel .actions {margin-top:12px}
    .dss .device {margin:20px 0 8px}
    .dss .device h3 {margin:0}
    .dss label {display:flex;align-items:center;gap:7px;padding:4px 0;font-size:13px}
    .dss input[type=checkbox] {accent-color:#245be1;width:15px;height:15px}
    .dss input[type=search] {border:1px solid color-mix(in srgb,currentColor 17%,transparent);border-radius:8px;padding:8px 12px;min-width:0;width:100%;background:transparent;font:inherit;color:inherit}
    .dss .result {margin:12px 0;padding:10px 14px;background:color-mix(in srgb,currentColor 6%,transparent);border-radius:10px}
    .dss .dot {display:inline-block;width:7px;height:7px;border-radius:50%;background:#23a66f;vertical-align:2px;margin-right:8px}
    .dss .dot.off {background:#999}
    @container(max-width:520px){.dss main{padding:10px 12px 38px}.dss .line>div:first-child{width:100%}}
    `;
    const time = (date) => (date ? new Date(date).toLocaleString() : 'Never');
    const outcomes = {
      installed: 'Installed. Restart DSH on the receiving machine.',
      current: 'Already up to date.',
      local: 'The receiving machine has a newer copy.',
      blocked: 'Blocked on this device.',
      frozen: 'Frozen on this device.',
      private: 'This plugin is private on the receiving device.',
      conflict: 'Choose a copy on the receiving device under This machine.',
      untrusted: 'This device must trust the sender first.',
      busy: 'A sync is running. Try again shortly.',
      stale: 'Device or copy unavailable. Refresh the library.',
      failed: 'Could not install. Check the receiving device.',
      unreachable: 'No confirmation. Check the connection and dsh-share version.',
    };
    function Page() {
      const [data, setData] = useState({ rows: [], peers: [], errors: [] });
      const [failure, setFailure] = useState('');
      const [pending, setPending] = useState(false);
      const [confirm, setConfirm] = useState(null);
      const [network, setNetwork] = useState(false);
      const [query, setQuery] = useState('');
      const [transfer, setTransfer] = useState(null);
      const [receipt, setReceipt] = useState(null);
      const current = useRef(0);
      const online = data.peers.filter((p) => !p.offline);
      const lookup = new Map(data.rows.map((r) => [r.name, r]));
      const matches = (name) => name.toLowerCase().includes(query.trim().toLowerCase());
      const busy = pending || data.busy;
      async function load(input) {
        const id = ++current.current;
        if (input) {
          setPending(true);
          setFailure('');
          setConfirm(null);
          setTransfer(null);
          setReceipt(null);
        }
        try {
          const res = await fetch('/plugins/dshshare/state', {
            method: input ? 'POST' : 'GET',
            headers: { 'X-DSHShare-UI': '1', 'Content-Type': 'application/json' },
            cache: 'no-store',
            body: JSON.stringify(input),
          });
          const result = await res.json();
          if (!res.ok) throw new Error(result.error || 'DSH could not complete the request.');
          if (id === current.current) {
            setData(result);
            if (input) setFailure('');
            if (result.results) setReceipt({ name: input.name, results: result.results });
          }
        } catch (err) {
          if (id === current.current) setFailure(err.message);
        } finally {
          if (input) setPending(false);
        }
      }
      useEffect(() => {
        if (pending) return;
        void load();
        const timer = setInterval(() => void load(), 5000);
        return () => {
          clearInterval(timer);
        };
      }, [pending]);
      const button = (text, onClick, props = {}) =>
        h('button', { type: 'button', disabled: busy, onClick, ...props }, text);
      const chooseTab = (open) => {
        setNetwork(open);
        setConfirm(null);
        setTransfer(null);
        setQuery('');
        void load({ type: 'refresh' });
      };
      const targets = (r) => {
        const selected = transfer.targets;
        return h(
          'div',
          { className: 'panel' },
          h('strong', null, 'Push ' + r.name + ' to…'),
          h('small', null, 'Only devices that trust this machine can install the plugin.'),
          ...online.map((p) =>
            h(
              'label',
              { key: p.id },
              h('input', {
                type: 'checkbox',
                checked: selected.includes(p.id),
                onChange: (e) =>
                  setTransfer({
                    ...transfer,
                    targets: e.target.checked ? [...selected, p.id] : selected.filter((id) => id !== p.id),
                  }),
              }),
              p.machine,
            ),
          ),
          h(
            'div',
            { className: 'actions' },
            button(
              'Push to ' + selected.length + ' ' + (selected.length === 1 ? 'device' : 'devices'),
              () => load(transfer),
              { className: 'primary', disabled: busy || !selected.length },
            ),
            button('Cancel', () => setTransfer(null)),
          ),
        );
      };
      const libraryRow = (p, r) => {
        const local = lookup.get(r.name);
        const status = local?.status;
        const message = local?.private
          ? 'Private here'
          : status === 'blocked'
            ? 'Blocked here'
            : status === 'frozen'
              ? 'Frozen here'
              : status === 'conflict'
                ? 'Conflict'
                : local?.hash === r.hash
                  ? 'Up to date'
                  : '';
        const input = { type: 'fetch', id: p.id, name: r.name, hash: r.hash };
        const confirming = transfer?.type === 'fetch' && transfer.id === p.id && transfer.name === r.name;
        return h(
          'div',
          { key: r.name, className: 'item' },
          h(
            'div',
            { className: 'line' },
            h(
              'div',
              null,
              h('strong', null, r.name),
              '  ' + r.version,
              h(
                'small',
                null,
                [
                  local?.version && local.hash !== r.hash && 'Here ' + local.version,
                  time(r.changed),
                  r.hash.slice(0, 8),
                ]
                  .filter(Boolean)
                  .join(' · '),
              ),
            ),
            button(message || 'Fetch', () => (p.trusted ? load(input) : setTransfer(input)), {
              disabled: busy || !!message,
            }),
          ),
          confirming &&
            h(
              'div',
              { className: 'panel' },
              h(
                'p',
                null,
                'Install ' +
                  r.name +
                  ' from ' +
                  p.machine +
                  ' once? Its code can run with your account permissions. This won’t enable automatic sync.',
              ),
              h(
                'div',
                { className: 'actions' },
                button('Fetch once', () => load({ ...transfer, confirm: true }), {
                  className: 'primary',
                  disabled: busy || transfer.hash !== r.hash,
                }),
                button('Cancel', () => setTransfer(null)),
              ),
            ),
        );
      };
      const library = () =>
        h(
          'div',
          null,
          h(
            'p',
            null,
            'Fetch a single plugin, or trust a device for automatic installs and pushes. Plugins run with your permissions.',
          ),
          h('input', {
            type: 'search',
            placeholder: 'Find a plugin or device',
            'aria-label': 'Find a plugin or device',
            value: query,
            onChange: (e) => setQuery(e.target.value),
          }),
          !online.length &&
            h(
              'div',
              { className: 'panel' },
              'No peers online. Open DSH with dsh-share on another Tailscale device, then refresh.',
            ),
          query &&
            !data.peers.some((p) => matches(p.machine) || p.plugins?.some((r) => matches(r.name))) &&
            h('p', null, 'No matching devices or plugins.'),
          ...data.peers.map((p) => {
            const rows = (p.plugins ?? []).filter((r) => matches(p.machine) || matches(r.name));
            if (!rows.length && !matches(p.machine)) return null;
            return h(
              'section',
              { key: p.id },
              h(
                'div',
                { className: 'line device' },
                h(
                  'div',
                  null,
                  h('h3', null, h('span', { className: 'dot' + (p.offline ? ' off' : '') }), p.machine),
                  h(
                    'small',
                    null,
                    [
                      p.offline ? 'Offline' : p.plugins.length + ' shared',
                      p.trusted ? 'Trusted' : 'One-time fetch only',
                    ].join(' · '),
                  ),
                ),
                button(
                  p.trusted ? 'Stop trusting' : 'Trust and sync',
                  () => load({ type: 'trust', id: p.id, value: !p.trusted }),
                  { 'aria-pressed': p.trusted },
                ),
              ),
              !p.offline && !p.plugins.length && h('small', null, 'This device has no shared plugins.'),
              ...rows.map((r) => libraryRow(p, r)),
            );
          }),
        );
      const row = (r) => {
        const rule = (value) => load({ type: 'rule', name: r.name, value });
        const blocked = r.status === 'blocked',
          frozen = r.status === 'frozen';
        return h(
          'section',
          { key: r.name, className: 'item' },
          h(
            'div',
            { className: 'line' },
            h(
              'div',
              null,
              h('strong', null, r.name),
              r.version && '  ' + r.version,
              h(
                'small',
                null,
                [
                  r.status === 'conflict' ? 'Conflict · Choose a copy' : r.status,
                  r.version && (r.private ? 'Private' : r.receiveOnly ? 'Receive only' : 'Shared'),
                  r.machine,
                  r.changed && time(r.changed),
                ]
                  .filter(Boolean)
                  .join(' · '),
              ),
            ),
            h(
              'div',
              { className: 'actions' },
              r.version &&
                button(r.private || r.receiveOnly ? 'Share' : 'Keep private', () =>
                  load({ type: 'visibility', name: r.name, value: !(r.private || r.receiveOnly) }),
                ),
              r.version &&
                !r.private &&
                !r.receiveOnly &&
                !r.copies &&
                button(
                  'Push',
                  () => {
                    setConfirm(null);
                    setTransfer({ type: 'push', name: r.name, hash: r.hash, targets: [] });
                  },
                  {
                    disabled: busy || !online.length,
                    title: online.length ? 'Choose devices' : 'Open dsh-share on another device first',
                  },
                ),
              button(frozen ? 'Unfreeze' : 'Freeze', () => rule(frozen ? 'sync' : 'frozen'), {
                'aria-pressed': frozen,
                disabled: busy || blocked || !r.version,
              }),
              button(
                blocked ? 'Unblock' : 'Block',
                () => {
                  setTransfer(null);
                  blocked ? rule('sync') : setConfirm(r.name);
                },
                {
                  'aria-pressed': blocked,
                },
              ),
            ),
          ),
          transfer?.type === 'push' && transfer.name === r.name && targets(r),
          confirm === r.name &&
            h(
              'div',
              { className: 'notice' },
              h(
                'p',
                null,
                'Remove ' +
                  r.name +
                  ' from this profile and prevent reinstall here? Other machines keep their copies.',
              ),
              h(
                'div',
                { className: 'actions' },
                button('Remove and block', () => rule('blocked')),
                button('Cancel', () => setConfirm(null)),
              ),
            ),
          !r.private &&
            r.copies &&
            h(
              'div',
              { className: 'notice' },
              h(
                'p',
                null,
                'Sync paused for this plugin. Choose the copy other machines should get on their next sync.',
              ),
              h(
                'div',
                { className: 'copies' },
                ...r.copies.map((c) =>
                  button(
                    h(
                      'span',
                      null,
                      'Keep ' + c.machine + ' · ' + c.version,
                      h('small', null, time(c.changed)),
                      h('code', null, c.hash.slice(0, 12)),
                    ),
                    () => load({ type: 'choose', name: r.name, hash: c.hash, fingerprint: r.fingerprint }),
                    { key: c.hash, title: c.hash },
                  ),
                ),
              ),
            ),
        );
      };
      return h(
        'div',
        { className: 'dss' },
        h('style', null, css),
        h(
          'main',
          null,
          h(
            'header',
            null,
            h(
              'div',
              null,
              h('h2', null, 'Plugin sync'),
              h('small', null, 'Last check · ' + time(data.lastSync)),
            ),
            h(
              'div',
              { className: 'actions' },
              h(
                'select',
                {
                  'aria-label': 'Automatic sync interval',
                  disabled: busy,
                  value: data.interval ?? 60,
                  onChange: (e) => load({ type: 'interval', value: Number(e.target.value) }),
                },
                ...[0, 15, 30, 60, 180, 360].map((v) =>
                  h(
                    'option',
                    { key: v, value: v },
                    v === 0
                      ? 'Manual only'
                      : v === 60
                        ? 'Every hour'
                        : v < 60
                          ? 'Every ' + v + ' minutes'
                          : 'Every ' + v / 60 + ' hours',
                  ),
                ),
              ),
              button(
                busy ? 'Checking…' : network ? 'Refresh' : 'Sync now',
                () => load({ type: network ? 'refresh' : 'sync' }),
                {
                  className: 'primary',
                },
              ),
            ),
          ),
          h(
            'div',
            { 'aria-live': 'polite' },
            ...[failure, data.problem, ...data.errors]
              .filter(Boolean)
              .map((msg, i) => h('div', { key: i, className: 'notice' }, msg)),
            data.restart && h('div', { className: 'notice' }, 'Restart DSH to load the profile changes.'),
          ),
          h(
            'nav',
            { className: 'switcher', 'aria-label': 'Plugin views' },
            button('This machine', () => chooseTab(false), { 'aria-pressed': !network }),
            button('Network Library', () => chooseTab(true), { 'aria-pressed': network }),
          ),
          receipt &&
            h(
              'div',
              { className: 'result', role: 'status' },
              h('strong', null, receipt.name),
              ...receipt.results.map((r, i) =>
                h('div', { key: i }, r.machine + ' · ' + outcomes[r.status]),
              ),
            ),
          network
            ? library()
            : h(
                'div',
                null,
                h(
                  'label',
                  null,
                  h('input', {
                    type: 'checkbox',
                    disabled: busy,
                    checked: !!data.privateDefault,
                    onChange: (e) => load({ type: 'privateDefault', value: e.target.checked }),
                  }),
                  'Keep new plugins private by default',
                ),
                h(
                  'small',
                  null,
                  'Shared plugins are visible to reachable Tailnet devices. Review code and settings before sharing.',
                ),
                h('h3', null, 'Plugins · ' + data.rows.length),
                h('p', null, 'Freeze keeps this version. Block removes the plugin from this machine.'),
                !data.rows.length &&
                  h(
                    'div',
                    { className: 'panel' },
                    'Install a DSH plugin here or fetch one from the Network Library.',
                  ),
                ...data.rows.map(row),
              ),
        ),
      );
    }
    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('plugins.tab', () =>
          ctx.slots.register({ name: 'plugins.tab', id: 'dshshare', label: () => 'dsh-share' }, Page),
        );
      },
    };
  },
});
