'use strict';

// All offsets below are for the wire format, including the report ID.
const protocol = (() => {
  const filters = [0xfa7b, 0xfa7c].map(productId => ({ vendorId: 0x25a7, productId }));
  const hex = (n, width = 2) => n.toString(16).padStart(width, '0').toUpperCase();
  const bytes = data => Array.from(data, b => hex(b)).join(' ');

  function reports(collections) {
    const result = [];
    function visit(c) {
      for (const kind of ['input', 'feature', 'output']) {
        for (const report of c[kind + 'Reports']) {
          const bits = report.items.reduce((sum, item) => sum + item.reportSize * item.reportCount, 0);
          result.push({ page: c.usagePage, usage: c.usage, kind, id: report.reportId, bits });
        }
      }
      c.children.forEach(visit);
    }
    collections.forEach(visit);
    return result;
  }

  function endpoints(devices) {
    const candidates = (kind, id) => devices.filter(d => d.reports.some(r =>
      r.kind === kind && r.id === id && r.bits === 128));
    const tx = candidates('feature', 8);
    const rx = candidates('input', 9);
    if (tx.length > 1 || rx.length > 1 || new Set(devices.map(d => d.productId)).size > 1) {
      throw Error('发现多组设备。请断开，拔掉多余设备后重连，避免混用接口。');
    }
    if (!tx.length || !rx.length) return null;
    return { tx: tx[0].device, rx: rx[0].device };
  }

  function request(cmd, address = 0, payload) {
    const frame = new Uint8Array(17);
    frame.set([8, cmd]);
    switch (cmd) {
      case 1: // CheckPsd: four values in 1..100, padded to eight bytes.
        frame[5] = 8;
        crypto.getRandomValues(frame.subarray(6, 10));
        for (let i = 6; i < 10; i++) frame[i] = frame[i] % 100 + 1;
        break;
      case 3: case 4: case 14: break;
      case 7:
        if (!(payload instanceof Uint8Array) || ![2,4,7].includes(payload.length) ||
            !Number.isInteger(address) || address < 0 || address + payload.length > 181 ||
            (payload.reduce((a,b) => a+b,0) & 255) !== 0x55) throw Error('写入记录不合法');
        frame.set([0, address, payload.length, ...payload], 3);
        break;
      case 16:
        if (!Number.isInteger(payload) || payload < 0 || payload > 3) throw Error('无效配置编号');
        frame.set([1, payload], 5);
        break;
      case 8:
        if (!Number.isInteger(address) || address < 0 || address > 180) throw Error('超出配置区');
        frame.set([0, address, 10], 3);
        break;
      default: throw Error('不支持的命令');
    }
    frame[16] = 0x55 - frame.reduce((a, b) => a + b, 0);
    return frame;
  }

  function decode(data, sensor) {
    const valid = (start, size) => (data.subarray(start, start + size).reduce((a, b) => a + b, 0) & 255) === 0x55;
    const rate = { 1: 1000, 2: 500, 4: 250, 8: 125 }[data[0]];
    const count = data[2], current = data[4];
    if (data.length !== 190 || !rate || count < 1 || count > 8 || current >= count ||
        ![0, 2, 4].every(n => valid(n, 2))) throw Error('配置头或参数校验异常，请对照原厂驱动。');
    const axis = (value, flags) => (value + 1) * 50 * (flags & 1 ? 2 : 1) *
      (sensor === '3370' && (flags & 2) ? 2 : 1);
    const levels = [];
    for (let i = 0; i < count; i++) {
      const p = 12 + i * 4;
      if (!valid(p, 4)) throw Error(`第 ${i + 1} 档 DPI 校验异常`);
      const flags = data[p + 2];
      const x = axis(data[p], flags), y = axis(data[p + 1], flags >> 4);
      levels.push(x === y ? String(x) : `${x} × ${y}`);
    }
    return { rate, levels, current };
  }
  return { filters, hex, bytes, reports, endpoints, request, decode };
})();
