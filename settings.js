'use strict';

// Editable records only. Never copy a BIN or unrecognized bytes to the device.
const settings = (() => {
  const { hex, bytes } = protocol;
  const rates = { 1: '1000 Hz', 2: '500 Hz', 4: '250 Hz', 8: '125 Hz' };
  const modes = { 2: '常亮', 1: '呼吸', 0: '流光', 3: '霓虹', 5: '单色流动', 7: '彩色呼吸', 4: '关闭' };
  const keyNames = ['左键', '右键', '中键', '后退', '前进', 'DPI 循环'];
  const codes = [[1,1,0], [1,2,0], [1,4,0], [1,8,0], [1,16,0], [2,1,0]];
  const indicator = [16,30,60,90,128,150,180,210,230,255];
  const speed = [255,230,210,190,170,150,130,110,70,40];
  const brightness = [45,50,75,100,125,150,175,200,225,255];
  const flowSpeed = [10,9,8,7,6,5,4,3,2,1];
  const flowBrightness = [72,92,112,132,152,172,192,212,232,252];
  const list = (values, format) => Object.fromEntries(values.map((v, i) => [v, format(v, i)]));
  const indices = n => Array.from({ length:n }, (_, i) => i);
  const choices = n => list(indices(n), i => `第 ${i + 1} 档`);
  const boolean = { 0:'关闭', 1:'开启' };
  const simple = new Map([
    [0, ['回报率', rates]], [10, ['LOD 抬起距离', { 1:'1 档', 2:'2 档' }]],
    [0xa9, ['按键消抖', list(indices(16).map(i => i + 1), v => `${v} ms`)]],
    [0xad, ['自动休眠', list([1,3,6,30,60,90,120,150,180,210,240], v => `${10*v} 秒`)]],
    [0xaf, ['直线修正', boolean]], [0xb1, ['波纹控制', boolean]], [0xb3, ['移动时关闭灯光', boolean]],
    [0x4e, ['DPI 指示灯亮度', list(indicator, (_, i) => `${i+1} / 10`)]]
  ]);
  const rgb = values => '#' + Array.from(values, v => hex(v)).join('');
  const parseRGB = color => {
    if (!/^#[a-f0-9]{6}$/i.test(color)) throw Error('颜色无效');
    return color.slice(1).match(/../g).map(s => parseInt(s, 16));
  };
  const same = (a,b) => a.length === b.length && a.every((v,i) => v === b[i]);
  function record(values) {
    return Uint8Array.of(...values, 0x55 - values.reduce((a,b) => a+b, 0));
  }
  function check(condition, message) { if (!condition) throw Error(message); }
  function validRecord(data) { return (data.reduce((a,b) => a+b, 0) & 255) === 0x55; }
  function lightTables(mode) {
    return mode === 0 ? [flowSpeed, flowBrightness] : [speed, brightness];
  }
  function light(data, mode, color, fast, bright) {
    check(Object.hasOwn(modes, mode), '未知灯效');
    if (mode === 4) return record([4, ...data.slice(0xa1, 0xa6)]);
    const [speeds, lights] = lightTables(mode);
    check(speeds[fast] && lights[bright], '灯光参数无效');
    return record([mode, ...parseRGB(color), speeds[fast], lights[bright]]);
  }
  function fields(data) {
    const result = [];
    function add(group, address, name, size, options, value, encode) {
      const current = data.slice(address, address + size);
      result.push({ group, address, name, size, current, options, value, encode });
    }
    function option(group, address, name, options) {
      add(group, address, name, 2, options, data[address], v => {
        check(Object.hasOwn(options, v), '参数超出允许范围');
        return record([Number(v)]);
      });
    }
    for (const [addr, [name, options]] of simple) {
      option(addr === 0x4e ? 'lights' : addr === 0 ? 'performance' : 'advanced', addr, name, options);
    }
    option('performance', 4, '当前 DPI 档位', choices(data[2]));
    const counts = indices(6).map(i => i+1).filter(n => n > data[4]);
    option('performance', 2, '启用档数', list(counts, n => `${n} 档`));
    for (let i=0; i<6; i++) {
      const start = 12 + i*4, color = start + 32;
      add('performance', start, `档位 ${i+1} · DPI`, 4, 'dpi', (data[start]+1)*50, v => {
        const raw = Number(v)/50 - 1;
        check(Number.isInteger(raw) && raw >= 0 && raw <= 255, 'DPI 须为 50 至 12800 之间的 50 倍数');
        return record([raw,raw,0]);
      });
      add('performance', color, `档位 ${i+1} · 颜色`, 4, 'color', rgb(data.slice(color,color+3)), v => record(parseRGB(v)));
      const key = 96 + i*4;
      const code = codes.findIndex(c => same(c, data.subarray(key,key+3)));
      add('keys', key, ['左键','右键','滚轮按下','后侧键','前侧键','DPI 键'][i], 4,
        list(indices(codes.length), j => keyNames[j]), code, v => {
          check(Number.isInteger(+v) && codes[+v], '未知按键映射');
          return record(codes[+v]);
        });
    }
    add('lights', 160, '主灯效果', 7, 'light', data[160]);
    return result;
  }
  function describe(field, data) {
    if (field.options === 'dpi') return `${(data[0]+1)*50} DPI`;
    if (field.options === 'color') return rgb(data.slice(0,3));
    if (field.options === 'light') {
      if (data[0] === 4) return modes[4];
      const [speeds, lights] = lightTables(data[0]);
      return `${modes[data[0]]} ${rgb(data.slice(1,4))} · 速度 ${speeds.indexOf(data[4])+1} · 亮度 ${lights.indexOf(data[5])+1}`;
    }
    if (field.group === 'keys') return keyNames[codes.findIndex(c => same(c,data.subarray(0,3)))] || '自定义';
    return field.options[data[0]] || `原始值 ${data[0]}`;
  }
  // Re-run the same constraints on imported records and on manual changes.
  function change(data, address, next) {
    const field = fields(data).find(f => f.address === address);
    check(field && field.size === next.length, '不允许写入该区域');
    const { current, group, options, name } = field;
    check(validRecord(current) && validRecord(next), `${name} 校验失败`);
    check(!same(current,next), '该设置没有变化');
    for (const item of [current,next]) {
      if (group === 'keys') {
        check(codes.some(c => same(c,item.subarray(0,3))), '不覆盖未识别的按键或宏');
      } else if (options === 'dpi') {
        check(item[0] === item[1] && item[2] === 0, '只支持 X/Y 相同且无高位倍率的 DPI');
      } else if (options === 'light') {
        const [speeds, lights] = lightTables(item[0]);
        check(Object.hasOwn(modes,item[0]) && (item[0] === 4 || (speeds.includes(item[4]) && lights.includes(item[5]))), '未知灯光参数');
      } else if (options !== 'color') check(Object.hasOwn(options, item[0]), `${name} 不在支持范围内`);
    }
    if (options === 'light' && next[0] === 4) check(same(next.slice(1,6), current.slice(1,6)), '关灯时须保留原参数');
    const after = data.slice();
    after.set(next,address);
    if (group === 'keys') {
      check(indices(6).some(i => same(after.subarray(96+i*4,100+i*4),record(codes[0]))), '必须至少保留一个左键。请先把其他按钮设为左键。');
    }
    protocol.decode(after,'3395');
    return { address, next, after, name, summary:`${name}：${describe(field,current)} → ${describe(field,next)}\n0x${hex(address,4)}  ${bytes(current)} → ${bytes(next)}` };
  }
  function allowed(devices, channel, cid, mid) {
    if (cid !== 2 || mid !== 7 || channel.tx !== channel.rx) return false;
    const d = devices.find(item => item.device === channel.tx);
    return !!d && d.vendorId === 0x25a7 && d.productId === 0xfa7c &&
      d.reports.some(r => r.kind === 'feature' && r.id === 8 && r.page === 0xff02 && r.usage === 2 && r.bits === 128) &&
      d.reports.some(r => r.kind === 'input' && r.id === 9 && r.page === 0xff01 && r.usage === 0 && r.bits === 128);
  }
  return { fields, change, allowed, same, modes, light, lightTables, rgb };
})();
