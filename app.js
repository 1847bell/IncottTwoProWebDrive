'use strict';

const $ = id => document.getElementById(id);
const { hex, bytes } = protocol;
const supported = window.isSecureContext && !!navigator.hid;
let devices = [], channel = null, pending = null, snapshot = null;
let busy = false, generation = 0;
let currentProfile = null;
let activeIdentity = null, syncNeeded = false, syncTimer;
const sessionLog = [];

function log(tag, text) {
  const box = $('log');
  const line = document.createElement('div');
  const time = document.createElement('time');
  time.textContent = new Date().toTimeString().slice(0, 8);
  const label = document.createElement('b');
  label.textContent = tag;
  sessionLog.push(`${time.textContent} ${tag} ${text}`);
  if (tag === 'ERR') line.className = 'err';
  line.append(time, label, text);
  box.append(line);
  if (box.childElementCount > 500) box.firstChild.remove();
  if ($('tools').open && !box.hidden) box.scrollTop = box.scrollHeight;
}

function status(message, error = false) {
  $('status').textContent = message;
  $('status').classList.toggle('error', error);
  editor.note(message,error);
}
function fail(error) {
  const message = error.message || String(error);
  log('ERR', message);
  status(message, true);
}
function controls(loading = '') {
  $('loadingToast').hidden = !loading;
  $('loadingLabel').textContent = loading;
  $('loadingProgress').textContent = '';
  $('connect').disabled = busy || !supported;
  $('connect').hidden = !!channel;
  $('connect').querySelector('span').textContent = devices.length ? '补选接口' : '连接鼠标';
  $('disconnect').hidden = !devices.length;
  $('read').disabled = $('battery').disabled = !channel || busy;
  $('backup').disabled = !snapshot || busy;
  $('manualBackup').disabled = busy || !activeIdentity?.writable;
  $('connection').textContent = channel ? snapshot ? '已连接' : '接口已就绪' : devices.length ? '接口不完整' : '未连接';
  $('connection').parentElement.classList.toggle('live', !!channel);
  editor.lock(busy);
  if (!busy && syncNeeded) {
    if (activeIdentity?.writable) scheduleSync();
    else syncNeeded = false;
  }
}
function clearConfig() {
  snapshot = null;
  currentProfile = null;
  activeIdentity = null;
  syncNeeded = false;
  clearTimeout(syncTimer);
  editor.load(null,null,null);
  $('profile').textContent = $('dpi').textContent = $('rate').textContent = $('levels').textContent = '—';
  $('stage').textContent = '档位未读取';
  $('dump').textContent = '读取完成后显示 190 字节原始数据。';
}
function clearPower() {
  $('miniPower').parentElement.hidden = true;
  $('power').textContent = '—';
  $('charging').textContent = '充电状态未知';
}

async function disconnect(message) {
  const version = ++generation;
  busy = true;
  if (pending) pending.finish(Error('设备已断开'));
  const opened = devices.map(d => d.device);
  channel?.rx.removeEventListener('inputreport', onInput);
  devices = [];
  channel = null;
  clearPower();
  clearConfig();
  $('sensor').textContent = '传感器未识别';
  $('identity').textContent = '等待识别设备';
  $('interfaces').textContent = '连接后显示可访问的 HID 集合和报告长度。';
  status(message);
  log('HID', message);
  controls();
  for (const device of opened) {
    if (device.opened) await device.close().catch(e => log('ERR', e.message));
  }
  if (generation === version) { busy = false; controls(); }
}

async function connect() {
  const version = generation;
  busy = true;
  controls();
  try {
    const selected = await navigator.hid.requestDevice({ filters: protocol.filters });
    if (version !== generation) return;
    if (!selected.length) {
      status('未选择设备。若列表为空，请检查连接，或改用另一种连接方式。');
      return;
    }
    for (const device of selected) {
      if (devices.some(d => d.device === device)) continue;
      const { productId, vendorId, productName } = device;
      const reports = protocol.reports(device.collections);
      devices.push({ device, productId, vendorId, productName, reports });
      log('HID', `${productName} · ${hex(vendorId, 4)}:${hex(productId, 4)} · ${reports.length} 个报告`);
    }
    $('identity').textContent = devices.map(d => `${d.productName} · 25A7:${hex(d.productId, 4)}`).join(' / ');
    $('interfaces').textContent = devices.map((d, i) => {
      const details = d.reports.map(r => `  ${hex(r.page, 4)}:${hex(r.usage, 4)}    ${r.kind.padEnd(8)} ID ${hex(r.id)}    ${r.bits} bit`);
      return [`#${i + 1}  ${d.productName}  25A7:${hex(d.productId, 4)}`, ...details].join('\n');
    }).join('\n\n');
    const pair = protocol.endpoints(devices);
    if (!pair) {
      $('tools').open = true;
      showView('interfaces');
      throw Error('未同时找到 128 位 Feature 08 和 Input 09。可补选同一鼠标的另一接口，或导出诊断。');
    }
    for (const device of new Set([pair.rx, pair.tx])) {
      if (!device.opened) await device.open();
      if (version !== generation) {
        if (device.opened) await device.close();
        return;
      }
    }
    channel = pair;
    channel.rx.addEventListener('inputreport', onInput);
    log('HID', 'Feature 08 / Input 09 就绪，自动读取配置。');
  } catch (error) {
    if (version === generation) fail(error);
    return;
  } finally {
    if (version === generation && !channel) { busy = false; controls(); }
  }
  return readDevice();
}

function onInput({ reportId, data }) {
  if (reportId !== 9) return;
  const payload = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  log('RX', `09 ${bytes(payload)}`);
  const matches = pending && payload[0] === pending.cmd;
  if (payload.length !== 16 || ((9 + payload.reduce((a,b) => a+b,0)) & 255) !== 0x55) {
    if (matches) pending.finish(Error('应答长度或校验错误，已停止。'));
    else log('ERR', '忽略损坏的异步报告');
    return;
  }
  if (payload[0] === 4 && payload[1] === 0 && payload[4] === 2 && payload[5] <= 100) {
    $('power').textContent = payload[5] + '%';
    $('charging').textContent = payload[6] ? '充电中' : '未充电';
    $('miniPower').textContent = `${payload[5]}%${payload[6] ? ' · 充电中' : ''}`;
    $('miniPower').parentElement.hidden = false;
  }
  if (payload[0] === 10 && payload[1] === 0 && payload[4] === 10 && (activeIdentity?.writable || busy && !snapshot)) {
    syncNeeded = true;
    if (!busy) scheduleSync();
  }
  if (!matches) return;
  if (payload[1] !== 0) return pending.finish(Error(`命令 ${hex(payload[0])} 返回状态 ${hex(payload[1])}`));
  const size = { 1:8, 3:1, 4:2, 14:1 }[pending.cmd];
  if (size && (payload[4] !== size || (pending.cmd === 4 && payload[5] > 100))) {
    return pending.finish(Error('设备响应数据无效'));
  }
  if (pending.cmd === 8 && (payload[2] !== 0 || payload[3] !== pending.address || payload[4] !== 10)) {
    return pending.finish(Error('配置应答地址或长度不符，已停止读取。请导出诊断。'));
  }
  if (pending.cmd === 7 || pending.cmd === 16) {
    const echo = pending.cmd === 16
      ? Uint8Array.of(0, 0, 1, pending.frame[6])
      : pending.frame.subarray(3, 6 + pending.frame[5]);
    if (!settings.same(echo, payload.subarray(2, 2 + echo.length))) {
      return pending.finish(Error('写入应答的地址、长度或数据不符'));
    }
  }
  pending.finish(null, payload.slice(5, 15));
}

// Register before sending: the input report may arrive before the send promise resolves.
function query(cmd, address = 0, payload) {
  const frame = protocol.request(cmd, address, payload);
  log('TX', bytes(frame));
  return new Promise((resolve, reject) => {
    function finish(error, data) {
      if (pending?.finish !== finish) return;
      clearTimeout(timer);
      pending = null;
      if (error) reject(error); else resolve(data);
    }
    const timer = setTimeout(() => finish(Error(`命令 ${hex(cmd)} 超时。请唤醒鼠标，确认原厂程序已退出，再重新连接。`)), 1800);
    pending = { cmd, address, frame, finish };
    channel.tx.sendFeatureReport(8, frame.subarray(1)).catch(finish);
  });
}

async function identify() {
  const [state] = await query(3);
  if (state !== 1) throw Error(`鼠标未就绪（${hex(state)}）。请移动鼠标唤醒后重试。`);
  const id = await query(1);
  const cid = id[4], mid = id[5];
  log('ID', `CID ${hex(cid)} · MID ${hex(mid)}`);
  if (cid !== 2 || mid < 1 || mid > 9) throw Error('设备型号不在原厂配置表中，已停止。请导出诊断。');
  const sensor = mid <= 4 ? '3370' : '3395';
  $('sensor').textContent = `PAW${sensor} · ${hex(cid)}${hex(mid)}`;
  return { sensor, writable: settings.allowed(devices, channel, cid, mid) };
}

async function readArea(version, action, change = null) {
  // Reads are aligned 10-byte blocks. A record can straddle two blocks.
  const first = change ? Math.floor(change.address / 10) * 10 : 0;
  const end = change ? change.address + change.next.length : 190;
  const raw = change ? change.after : new Uint8Array(190);
  const count = Math.ceil((end-first)/10);
  $('loadingLabel').textContent = `${action}…`;
  for (let offset = first; offset < end; offset += 10) {
    $('loadingProgress').textContent = `${(offset-first)/10+1} / ${count}`;
    const block = await query(8, offset);
    if (change) {
      const pos = block.findIndex((v,i) => raw[offset+i] !== v);
      if (pos !== -1) throw Error(`读回不一致：0x${hex(offset+pos,4)} 预期 ${hex(raw[offset+pos])}，实际 ${hex(block[pos])}`);
    } else raw.set(block,offset);
    await new Promise(resolve => setTimeout(resolve, 10));
    if (version !== generation) throw Error('设备已断开');
  }
  $('loadingProgress').textContent = '';
  return raw;
}

// 0A also follows profile switches. Trust the EEPROM, not inferred event fields.
function scheduleSync() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncDevice, 80);
}
async function syncDevice() {
  if (busy || !syncNeeded || !snapshot) return;
  syncNeeded = false;
  const version = generation;
  busy = true;
  controls('正在同步配置…');
  try {
    const [profile] = await query(14);
    if (profile > 3) throw Error(`未知配置编号：${profile}`);
    let raw;
    if (profile !== currentProfile) {
      raw = await readArea(version,'同步板载配置');
    } else {
      const header = await query(8,0);
      if (settings.same(header,snapshot.subarray(0,10))) return;
      raw = snapshot.slice();
      raw.set(header);
    }
    if ((await query(14))[0] !== profile) throw Error('同步时配置发生变化');
    if (version !== generation) return;
    display(raw,profile,activeIdentity);
    status(`设备已同步 · 配置 #${profile+1} · ${$('dpi').textContent} DPI · ${$('rate').textContent} Hz`);
  } catch (error) {
    if (version === generation) {
      clearConfig();
      fail(Error(`设备同步失败：${error.message}。请重新读取配置。`));
    }
  } finally {
    if (version === generation) { busy = false; controls(); }
  }
}

function display(raw, profile, identity) {
  const {rate, levels, current} = protocol.decode(raw, identity.sensor);
  snapshot = raw;
  activeIdentity = identity;
  currentProfile = profile;
  $('profile').textContent = `#${profile + 1}`;
  $('dump').textContent = Array.from({ length: 12 }, (_, i) =>
    `${hex(i * 16, 4)}  ${bytes(raw.subarray(i * 16, i * 16 + 16))}`).join('\n');
  $('rate').textContent = rate;
  $('dpi').textContent = levels[current];
  $('stage').textContent = `第 ${current + 1} 档 / 共 ${levels.length} 档`;
  $('levels').replaceChildren(...levels.map((level, i) => {
    const span = document.createElement('span');
    span.textContent = level;
    span.style.setProperty('--swatch',settings.rgb(raw.subarray(44+4*i,47+4*i)));
    if (i === current) span.className = 'current';
    return span;
  }));
  editor.load(raw,profile,identity.writable ? requestEdit : null);
}

async function readDevice(action = 'read') {
  const version = generation;
  const previousProfile = currentProfile;
  const backingUp = action === 'backup';
  busy = true;
  if (action === 'battery') clearPower(); else clearConfig();
  controls(backingUp ? '正在备份配置…' : action === 'battery' ? '正在查询电量…' : '正在读取配置…');
  showView('log');
  try {
    const identity = await identify();
    if (action === 'battery') {
      await query(4);
      status('电量已更新。');
      return;
    }
    const [profile] = await query(14);
    if (profile > 3) throw Error(`未知配置编号：${profile}`);
    const raw = await readArea(version,backingUp ? '正在备份配置' : '正在读取配置');
    if ((await query(14))[0] !== profile) throw Error('读取时配置发生变化，请重新读取。');
    if (version !== generation) return;
    display(raw,profile,identity);
    if (backingUp) {
      if (!identity.writable || profile !== previousProfile || syncNeeded) throw Error('设备或配置已变化，未创建备份。请核对后重试。');
      try { editor.backup(raw,profile); }
      catch (error) { throw Error(`本机备份失败：${error.message}。也可以下载当前 BIN。`); }
      const message = `配置 #${profile+1} 已备份到当前浏览器。`;
      log('BIN',message);
      status(message);
      return;
    }
    status(identity.writable ? '配置已读取。点击「应用」会直接写入鼠标，修改前可在「配置管理」中手动备份。' : '当前设备仅支持读取，未开放写入。');
    log('OK', '配置读取完成。');
    if (identity.writable) {
      try { await query(4); }
      catch (error) {
        if (version === generation) fail(Error(`配置已读取，但电量查询失败：${error.message}`));
      }
    }
  } catch (error) {
    if (version === generation) fail(error);
  } finally {
    if (version === generation) { busy = false; controls(); }
  }
}

function requestEdit(plan) {
  if (busy || !snapshot || !activeIdentity?.writable) return;
  if (syncNeeded) return status('正在同步设备，请稍后重新应用。');
  return applyEdit(plan,generation);
}

async function applyEdit(plan,version) {
  const switching = plan.profile !== undefined;
  busy = true;
  controls(switching ? '正在切换配置…' : '正在保存配置…');
  let sent = false;
  try {
    const identity = await identify();
    if (!identity.writable || (await query(14))[0] !== currentProfile) throw Error('设备或配置文件已变化');
    const before = await readArea(version,'写入前核对');
    if (!settings.same(before,snapshot) || (await query(14))[0] !== currentProfile || syncNeeded) throw Error('设备设置已变化');
    const target = switching ? plan.profile : currentProfile;
    const change = switching ? null : settings.change(before,plan.address,plan.next);
    $('loadingLabel').textContent = switching ? '正在切换配置…' : '正在保存配置…';
    sent = true;
    if (switching) await query(16,0,target);
    else await query(7,change.address,change.next);
    await new Promise(resolve => setTimeout(resolve, switching ? 200 : 50));
    if (version !== generation) return;
    if ((await query(14))[0] !== target) throw Error('配置编号与目标不符');
    const after = await readArea(version,'核对写入结果',change);
    if ((await query(14))[0] !== target) throw Error('读回时配置文件发生变化');
    display(after,target,identity);
    const message = switching ? '配置切换成功，已读取全部配置。' : `${change.name}修改成功，已核对应答与写入区块。`;
    status(message);
    log('OK',message);
  } catch (error) {
    if (version === generation) {
      clearConfig();
      fail(Error(`${error.message}。${sent ? '写入结果未确认，未重试。' : '未发送修改。'}请重新读取配置。`));
    }
  } finally {
    if (version === generation) { busy = false; controls(); }
  }
}

function showView(name) {
  for (const tab of document.querySelectorAll('[data-view]')) {
    const active = name === tab.dataset.view;
    tab.setAttribute('aria-pressed', String(active));
    $(tab.dataset.view).hidden = !active;
  }
  if (name === 'log') $('log').scrollTop = $('log').scrollHeight;
}
function save(filename, content, type) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([content], { type }));
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
for (const tab of document.querySelectorAll('[data-view]')) tab.onclick = () => showView(tab.dataset.view);
$('tools').ontoggle = () => {
  if ($('tools').open && !$('log').hidden) $('log').scrollTop = $('log').scrollHeight;
};
$('connect').onclick = connect;
$('disconnect').onclick = () => disconnect('已断开。重新连接后可再次查询。');
$('read').onclick = () => readDevice();
$('battery').onclick = () => readDevice('battery');
$('manualBackup').onclick = () => readDevice('backup');
$('backup').onclick = () => save('incott-0000-00bd.bin', snapshot, 'application/octet-stream');
$('export').onclick = () => {
  const report = {
    date: new Date().toISOString(), supported,
    devices: devices.map(({ vendorId, productId, productName, reports }) => ({ vendorId, productId, productName, reports })),
    log: sessionLog
  };
  save('incott-diagnostic.json', JSON.stringify(report, null, 2), 'application/json');
};
$('support').textContent = supported ? 'WebHID 可用' : 'WebHID 不可用';
$('support').classList.toggle('ok', supported);
if (supported) {
  navigator.hid.addEventListener('disconnect', event => {
    if (devices.some(d => d.device === event.device)) disconnect('设备已移除，读取已停止。');
  });
  log('SYS', '等待授权  ·  25A7:FA7B / 25A7:FA7C');
} else {
  fail(Error('请使用桌面版 Chrome 或 Edge 打开此文件。如被限制，请通过 localhost 或 HTTPS 访问。'));
}
controls();
