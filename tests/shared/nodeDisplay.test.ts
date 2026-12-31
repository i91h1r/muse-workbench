import { describe, expect, it } from 'vitest';
import { formatAccountNodeLabel, formatShortNodeName } from '../../src/shared/nodeDisplay';

describe('formatShortNodeName', () => {
  it('normalizes Chinese country names and 2-digit sequence numbers across diverse subscriptions', () => {
    // 当前订阅样式（含云厂商前缀、城市后缀、倍率与右侧说明）
    expect(formatShortNodeName('🇺🇸美国01 | 合适下载使用-0.01倍')).toEqual({
      flag: '🇺🇸',
      shortName: '美国-01',
      withFlag: '🇺🇸 美国-01',
    });
    expect(formatShortNodeName('🇯🇵AWS日本01 | 电信移动联通推荐')).toEqual({
      flag: '🇯🇵',
      shortName: '日本-01',
      withFlag: '🇯🇵 日本-01',
    });
    expect(formatShortNodeName('🇯🇵日本东京02-0.1倍 | 电信联通推荐')).toEqual({
      flag: '🇯🇵',
      shortName: '日本-02',
      withFlag: '🇯🇵 日本-02',
    });
    expect(formatShortNodeName('🇺🇸美国洛杉矶08 | 三网推荐')).toEqual({
      flag: '🇺🇸',
      shortName: '美国-08',
      withFlag: '🇺🇸 美国-08',
    });
    expect(formatShortNodeName('🇸🇬新加坡01-0.1倍 | 电信联通推荐')).toEqual({
      flag: '🇸🇬',
      shortName: '新加坡-01',
      withFlag: '🇸🇬 新加坡-01',
    });

    // 英文缩写、英文国家/城市名、无国旗自动补国旗、一位序号补零
    expect(formatShortNodeName('US 01')).toEqual({
      flag: '🇺🇸',
      shortName: '美国-01',
      withFlag: '🇺🇸 美国-01',
    });
    expect(formatShortNodeName('USA-2 | IEPL')).toEqual({
      flag: '🇺🇸',
      shortName: '美国-02',
      withFlag: '🇺🇸 美国-02',
    });
    expect(formatShortNodeName('JP_Tokyo_03')).toEqual({
      flag: '🇯🇵',
      shortName: '日本-03',
      withFlag: '🇯🇵 日本-03',
    });
    expect(formatShortNodeName('HK-BGP-1')).toEqual({
      flag: '🇭🇰',
      shortName: '香港-01',
      withFlag: '🇭🇰 香港-01',
    });
    expect(formatShortNodeName('SG04 [0.5x]')).toEqual({
      flag: '🇸🇬',
      shortName: '新加坡-04',
      withFlag: '🇸🇬 新加坡-04',
    });
    expect(formatShortNodeName('TW_02 | Hinet')).toEqual({
      flag: '🇹🇼',
      shortName: '台湾-02',
      withFlag: '🇹🇼 台湾-02',
    });
    expect(formatShortNodeName('KR Seoul 1')).toEqual({
      flag: '🇰🇷',
      shortName: '韩国-01',
      withFlag: '🇰🇷 韩国-01',
    });
    expect(formatShortNodeName('UK London 2')).toEqual({
      flag: '🇬🇧',
      shortName: '英国-02',
      withFlag: '🇬🇧 英国-02',
    });
    expect(formatShortNodeName('DE Frankfurt 01')).toEqual({
      flag: '🇩🇪',
      shortName: '德国-01',
      withFlag: '🇩🇪 德国-01',
    });
    expect(formatShortNodeName('CA Toronto 03')).toEqual({
      flag: '🇨🇦',
      shortName: '加拿大-03',
      withFlag: '🇨🇦 加拿大-03',
    });
    expect(formatShortNodeName('AU Sydney 1')).toEqual({
      flag: '🇦🇺',
      shortName: '澳大利亚-01',
      withFlag: '🇦🇺 澳大利亚-01',
    });
    expect(formatShortNodeName('NL 02')).toEqual({
      flag: '🇳🇱',
      shortName: '荷兰-02',
      withFlag: '🇳🇱 荷兰-02',
    });
    expect(formatShortNodeName('FR Paris 01')).toEqual({
      flag: '🇫🇷',
      shortName: '法国-01',
      withFlag: '🇫🇷 法国-01',
    });

    // 复杂中缀、干扰数字（CN2/IPv6/100Mbps/倍率）、中文简称/城市别名、仅国旗+序号、多源防重名后缀
    expect(formatShortNodeName('[VIP] 🇭🇰 香港 IPLC 专线 03')).toEqual({
      flag: '🇭🇰',
      shortName: '香港-03',
      withFlag: '🇭🇰 香港-03',
    });
    expect(formatShortNodeName('【高速】美国·洛杉矶·CN2 GIA·5')).toEqual({
      flag: '🇺🇸',
      shortName: '美国-05',
      withFlag: '🇺🇸 美国-05',
    });
    expect(formatShortNodeName('IPv6 日本原生 04 100Mbps')).toEqual({
      flag: '🇯🇵',
      shortName: '日本-04',
      withFlag: '🇯🇵 日本-04',
    });
    expect(formatShortNodeName('香港03-流媒体解锁')).toEqual({
      flag: '🇭🇰',
      shortName: '香港-03',
      withFlag: '🇭🇰 香港-03',
    });
    expect(formatShortNodeName('美西 2')).toEqual({
      flag: '🇺🇸',
      shortName: '美国-02',
      withFlag: '🇺🇸 美国-02',
    });
    expect(formatShortNodeName('狮城 01')).toEqual({
      flag: '🇸🇬',
      shortName: '新加坡-01',
      withFlag: '🇸🇬 新加坡-01',
    });
    expect(formatShortNodeName('台北 04')).toEqual({
      flag: '🇹🇼',
      shortName: '台湾-04',
      withFlag: '🇹🇼 台湾-04',
    });
    expect(formatShortNodeName('🇺🇸 01')).toEqual({
      flag: '🇺🇸',
      shortName: '美国-01',
      withFlag: '🇺🇸 美国-01',
    });
    expect(formatShortNodeName('US-01 [订阅B]')).toEqual({
      flag: '🇺🇸',
      shortName: '美国-01',
      withFlag: '🇺🇸 美国-01',
    });
    expect(formatShortNodeName('🇯🇵 东京原生')).toEqual({
      flag: '🇯🇵',
      shortName: '日本',
      withFlag: '🇯🇵 日本',
    });

    // 手动代理与未知地区兜底
    expect(formatShortNodeName('[手动] 美西住宅02')).toEqual({
      flag: '🇺🇸',
      shortName: '美国-02',
      withFlag: '🇺🇸 美国-02',
    });
    expect(formatShortNodeName('[手动] 公司网关')).toEqual({
      flag: '',
      shortName: '公司网关',
      withFlag: '公司网关',
    });
  });

  it('formats account node labels for node, manual, system, and unbound states', () => {
    expect(
      formatAccountNodeLabel({
        proxyMode: 'node',
        boundNodeName: '🇺🇸美国03 | 合适下载使用-0.01倍',
        manualProxyId: null,
      }),
    ).toEqual({
      flag: '🇺🇸',
      shortName: '美国-03',
      withFlag: '🇺🇸 美国-03',
      rawName: '🇺🇸美国03 | 合适下载使用-0.01倍',
    });

    expect(
      formatAccountNodeLabel(
        {
          proxyMode: 'manual',
          boundNodeName: null,
          manualProxyId: 'mp-1',
        },
        [{ id: 'mp-1', name: '美西住宅01' }],
      ),
    ).toEqual({
      flag: '🇺🇸',
      shortName: '美国-01',
      withFlag: '🇺🇸 美国-01',
      rawName: '美西住宅01',
    });

    expect(
      formatAccountNodeLabel({
        proxyMode: 'system',
        boundNodeName: null,
        manualProxyId: null,
      }),
    ).toEqual({
      flag: '',
      shortName: '系统网络',
      withFlag: '系统网络',
      rawName: '系统网络',
    });

    expect(
      formatAccountNodeLabel({
        proxyMode: 'node',
        boundNodeName: null,
        manualProxyId: null,
      }),
    ).toEqual({
      flag: '',
      shortName: '未绑节点',
      withFlag: '未绑节点',
      rawName: '未绑节点',
    });
  });
});
