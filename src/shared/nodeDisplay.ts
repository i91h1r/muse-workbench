import type { AccountRecord, ManualProxyRecord } from './types';

export interface FormattedNodeLabel {
  flag: string;
  shortName: string;
  withFlag: string;
}

export interface FormattedAccountNodeLabel extends FormattedNodeLabel {
  rawName: string;
}

interface CountryEntry {
  iso: string;
  zh: string;
  flag: string;
  zhTerms: string[];
  enTerms: string[];
  codes: string[];
}

function isoToFlag(iso: string): string {
  const upper = iso.toUpperCase();
  if (!/^[A-Z]{2}$/.test(upper)) return '';
  return String.fromCodePoint(
    0x1f1e6 + upper.charCodeAt(0) - 65,
    0x1f1e6 + upper.charCodeAt(1) - 65,
  );
}

function flagToIso(flag: string): string | null {
  const chars = Array.from(flag);
  if (chars.length !== 2) return null;
  const c1 = chars[0]!.codePointAt(0)! - 0x1f1e6;
  const c2 = chars[1]!.codePointAt(0)! - 0x1f1e6;
  if (c1 < 0 || c1 > 25 || c2 < 0 || c2 > 25) return null;
  return String.fromCharCode(65 + c1, 65 + c2);
}

const COUNTRY_ENTRIES: CountryEntry[] = [
  {
    iso: 'US',
    zh: '美国',
    flag: isoToFlag('US'),
    zhTerms: [
      '美国',
      '美西',
      '美东',
      '美中',
      '美南',
      '美北',
      '洛杉矶',
      '圣何塞',
      '硅谷',
      '西雅图',
      '纽约',
      '芝加哥',
      '达拉斯',
      '迈阿密',
      '凤凰城',
      '波特兰',
      '华盛顿',
      '旧金山',
      '亚特兰大',
      '拉斯维加斯',
      '丹佛',
      '波士顿',
      '休斯顿',
      '俄勒冈',
      '弗吉尼亚',
      '加州',
    ],
    enTerms: [
      'united states',
      'america',
      'los angeles',
      'san jose',
      'silicon valley',
      'seattle',
      'new york',
      'chicago',
      'dallas',
      'miami',
      'phoenix',
      'portland',
      'washington',
      'san francisco',
      'atlanta',
      'las vegas',
      'denver',
      'boston',
      'houston',
      'oregon',
      'virginia',
      'california',
      'ashburn',
      'fremont',
    ],
    codes: ['USA', 'US', 'LAX', 'SJC', 'SEA', 'NYC', 'ORD', 'DFW', 'MIA', 'SFO', 'IAD'],
  },
  {
    iso: 'JP',
    zh: '日本',
    flag: isoToFlag('JP'),
    zhTerms: ['日本', '东京', '大阪', '名古屋', '横滨', '福冈', '札幌', '神户', '京都', '日东', '日西'],
    enTerms: ['japan', 'tokyo', 'osaka', 'nagoya', 'yokohama', 'fukuoka', 'sapporo'],
    codes: ['JPN', 'JP', 'TYO', 'NRT', 'KIX'],
  },
  {
    iso: 'HK',
    zh: '香港',
    flag: isoToFlag('HK'),
    zhTerms: ['香港', '港岛', '九龙'],
    enTerms: ['hong kong', 'hongkong'],
    codes: ['HKG', 'HK'],
  },
  {
    iso: 'SG',
    zh: '新加坡',
    flag: isoToFlag('SG'),
    zhTerms: ['新加坡', '狮城', '星洲'],
    enTerms: ['singapore'],
    codes: ['SGP', 'SG', 'SIN'],
  },
  {
    iso: 'TW',
    zh: '台湾',
    flag: isoToFlag('TW'),
    zhTerms: ['台湾', '台北', '高雄', '台中', '台南', '新竹', '桃园', '彰化'],
    enTerms: ['taiwan', 'taipei', 'kaohsiung', 'taichung', 'hinet'],
    codes: ['TWN', 'TW', 'TPE'],
  },
  {
    iso: 'KR',
    zh: '韩国',
    flag: isoToFlag('KR'),
    zhTerms: ['韩国', '首尔', '釜山', '仁川', '春川'],
    enTerms: ['south korea', 'korea', 'seoul', 'busan', 'incheon'],
    codes: ['KOR', 'KR', 'ICN', 'SEL'],
  },
  {
    iso: 'GB',
    zh: '英国',
    flag: isoToFlag('GB'),
    zhTerms: ['英国', '伦敦', '曼彻斯特', '爱丁堡', '英格兰'],
    enTerms: ['united kingdom', 'britain', 'england', 'london', 'manchester'],
    codes: ['GBR', 'UK', 'GB', 'LHR', 'LON'],
  },
  {
    iso: 'DE',
    zh: '德国',
    flag: isoToFlag('DE'),
    zhTerms: ['德国', '法兰克福', '柏林', '慕尼黑', '杜塞尔多夫'],
    enTerms: ['germany', 'deutschland', 'frankfurt', 'berlin', 'munich'],
    codes: ['DEU', 'DE', 'FRA'],
  },
  {
    iso: 'FR',
    zh: '法国',
    flag: isoToFlag('FR'),
    zhTerms: ['法国', '巴黎', '马赛', '里昂'],
    enTerms: ['france', 'paris', 'marseille'],
    codes: ['FR', 'CDG'],
  },
  {
    iso: 'CA',
    zh: '加拿大',
    flag: isoToFlag('CA'),
    zhTerms: ['加拿大', '多伦多', '温哥华', '蒙特利尔', '渥太华'],
    enTerms: ['canada', 'toronto', 'vancouver', 'montreal'],
    codes: ['CAN', 'CA', 'YYZ', 'YVR'],
  },
  {
    iso: 'AU',
    zh: '澳大利亚',
    flag: isoToFlag('AU'),
    zhTerms: ['澳大利亚', '澳洲', '悉尼', '墨尔本', '布里斯班', '珀斯'],
    enTerms: ['australia', 'sydney', 'melbourne', 'brisbane', 'perth'],
    codes: ['AUS', 'AU', 'SYD', 'MEL'],
  },
  {
    iso: 'NL',
    zh: '荷兰',
    flag: isoToFlag('NL'),
    zhTerms: ['荷兰', '阿姆斯特丹', '鹿特丹'],
    enTerms: ['netherlands', 'holland', 'amsterdam'],
    codes: ['NLD', 'NL', 'AMS'],
  },
  {
    iso: 'IN',
    zh: '印度',
    flag: isoToFlag('IN'),
    zhTerms: ['印度', '孟买', '班加罗尔', '新德里', '钦奈'],
    enTerms: ['india', 'mumbai', 'bangalore', 'delhi', 'chennai'],
    codes: ['IND', 'BOM'],
  },
  {
    iso: 'TR',
    zh: '土耳其',
    flag: isoToFlag('TR'),
    zhTerms: ['土耳其', '伊斯坦布尔', '安卡拉'],
    enTerms: ['turkey', 'turkiye', 'istanbul'],
    codes: ['TUR', 'TR', 'IST'],
  },
  {
    iso: 'RU',
    zh: '俄罗斯',
    flag: isoToFlag('RU'),
    zhTerms: ['俄罗斯', '俄国', '莫斯科', '圣彼得堡', '伯力', '海参崴'],
    enTerms: ['russia', 'moscow', 'saint petersburg'],
    codes: ['RUS', 'RU'],
  },
  {
    iso: 'BR',
    zh: '巴西',
    flag: isoToFlag('BR'),
    zhTerms: ['巴西', '圣保罗', '里约'],
    enTerms: ['brazil', 'sao paulo'],
    codes: ['BRA', 'BR'],
  },
  {
    iso: 'AR',
    zh: '阿根廷',
    flag: isoToFlag('AR'),
    zhTerms: ['阿根廷', '布宜诺斯艾利斯'],
    enTerms: ['argentina', 'buenos aires'],
    codes: ['ARG', 'AR'],
  },
  {
    iso: 'MY',
    zh: '马来西亚',
    flag: isoToFlag('MY'),
    zhTerms: ['马来西亚', '大马', '吉隆坡'],
    enTerms: ['malaysia', 'kuala lumpur'],
    codes: ['MYS', 'MY', 'KUL'],
  },
  {
    iso: 'TH',
    zh: '泰国',
    flag: isoToFlag('TH'),
    zhTerms: ['泰国', '曼谷'],
    enTerms: ['thailand', 'bangkok'],
    codes: ['THA', 'TH', 'BKK'],
  },
  {
    iso: 'VN',
    zh: '越南',
    flag: isoToFlag('VN'),
    zhTerms: ['越南', '胡志明', '河内'],
    enTerms: ['vietnam', 'ho chi minh', 'hanoi'],
    codes: ['VNM', 'VN'],
  },
  {
    iso: 'PH',
    zh: '菲律宾',
    flag: isoToFlag('PH'),
    zhTerms: ['菲律宾', '马尼拉'],
    enTerms: ['philippines', 'manila'],
    codes: ['PHL', 'PH', 'MNL'],
  },
  {
    iso: 'ID',
    zh: '印尼',
    flag: isoToFlag('ID'),
    zhTerms: ['印度尼西亚', '印尼', '雅加达'],
    enTerms: ['indonesia', 'jakarta'],
    codes: ['IDN', 'CGK'],
  },
  {
    iso: 'CH',
    zh: '瑞士',
    flag: isoToFlag('CH'),
    zhTerms: ['瑞士', '苏黎世', '日内瓦'],
    enTerms: ['switzerland', 'zurich', 'geneva'],
    codes: ['CHE', 'CH', 'ZRH'],
  },
  {
    iso: 'SE',
    zh: '瑞典',
    flag: isoToFlag('SE'),
    zhTerms: ['瑞典', '斯德哥尔摩'],
    enTerms: ['sweden', 'stockholm'],
    codes: ['SWE', 'SE'],
  },
  {
    iso: 'IT',
    zh: '意大利',
    flag: isoToFlag('IT'),
    zhTerms: ['意大利', '米兰', '罗马'],
    enTerms: ['italy', 'milan', 'rome'],
    codes: ['ITA'],
  },
  {
    iso: 'ES',
    zh: '西班牙',
    flag: isoToFlag('ES'),
    zhTerms: ['西班牙', '马德里', '巴塞罗那'],
    enTerms: ['spain', 'madrid', 'barcelona'],
    codes: ['ESP', 'ES'],
  },
  {
    iso: 'PL',
    zh: '波兰',
    flag: isoToFlag('PL'),
    zhTerms: ['波兰', '华沙'],
    enTerms: ['poland', 'warsaw'],
    codes: ['POL', 'PL'],
  },
  {
    iso: 'IE',
    zh: '爱尔兰',
    flag: isoToFlag('IE'),
    zhTerms: ['爱尔兰', '都柏林'],
    enTerms: ['ireland', 'dublin'],
    codes: ['IRL', 'IE', 'DUB'],
  },
  {
    iso: 'AE',
    zh: '阿联酋',
    flag: isoToFlag('AE'),
    zhTerms: ['阿联酋', '迪拜', '阿布扎比'],
    enTerms: ['united arab emirates', 'dubai'],
    codes: ['UAE', 'AE', 'DXB'],
  },
  {
    iso: 'IL',
    zh: '以色列',
    flag: isoToFlag('IL'),
    zhTerms: ['以色列', '特拉维夫'],
    enTerms: ['israel', 'tel aviv'],
    codes: ['ISR', 'IL'],
  },
  {
    iso: 'ZA',
    zh: '南非',
    flag: isoToFlag('ZA'),
    zhTerms: ['南非', '约翰内斯堡'],
    enTerms: ['south africa', 'johannesburg'],
    codes: ['ZAF', 'ZA'],
  },
  {
    iso: 'MX',
    zh: '墨西哥',
    flag: isoToFlag('MX'),
    zhTerms: ['墨西哥'],
    enTerms: ['mexico'],
    codes: ['MEX', 'MX'],
  },
  {
    iso: 'CL',
    zh: '智利',
    flag: isoToFlag('CL'),
    zhTerms: ['智利', '圣地亚哥'],
    enTerms: ['chile', 'santiago'],
    codes: ['CHL', 'CL'],
  },
  {
    iso: 'NZ',
    zh: '新西兰',
    flag: isoToFlag('NZ'),
    zhTerms: ['新西兰', '奥克兰'],
    enTerms: ['new zealand', 'auckland'],
    codes: ['NZL', 'NZ'],
  },
  {
    iso: 'FI',
    zh: '芬兰',
    flag: isoToFlag('FI'),
    zhTerms: ['芬兰', '赫尔辛基'],
    enTerms: ['finland', 'helsinki'],
    codes: ['FIN', 'FI'],
  },
  {
    iso: 'NO',
    zh: '挪威',
    flag: isoToFlag('NO'),
    zhTerms: ['挪威', '奥斯陆'],
    enTerms: ['norway', 'oslo'],
    codes: ['NOR'],
  },
  {
    iso: 'DK',
    zh: '丹麦',
    flag: isoToFlag('DK'),
    zhTerms: ['丹麦', '哥本哈根'],
    enTerms: ['denmark', 'copenhagen'],
    codes: ['DNK', 'DK'],
  },
  {
    iso: 'AT',
    zh: '奥地利',
    flag: isoToFlag('AT'),
    zhTerms: ['奥地利', '维也纳'],
    enTerms: ['austria', 'vienna'],
    codes: ['AUT'],
  },
  {
    iso: 'BE',
    zh: '比利时',
    flag: isoToFlag('BE'),
    zhTerms: ['比利时', '布鲁塞尔'],
    enTerms: ['belgium', 'brussels'],
    codes: ['BEL'],
  },
  {
    iso: 'CZ',
    zh: '捷克',
    flag: isoToFlag('CZ'),
    zhTerms: ['捷克', '布拉格'],
    enTerms: ['czech', 'prague'],
    codes: ['CZE', 'CZ'],
  },
  {
    iso: 'GR',
    zh: '希腊',
    flag: isoToFlag('GR'),
    zhTerms: ['希腊', '雅典'],
    enTerms: ['greece', 'athens'],
    codes: ['GRC', 'GR'],
  },
  {
    iso: 'PT',
    zh: '葡萄牙',
    flag: isoToFlag('PT'),
    zhTerms: ['葡萄牙', '里斯本'],
    enTerms: ['portugal', 'lisbon'],
    codes: ['PRT', 'PT'],
  },
  {
    iso: 'UA',
    zh: '乌克兰',
    flag: isoToFlag('UA'),
    zhTerms: ['乌克兰', '基辅'],
    enTerms: ['ukraine', 'kyiv', 'kiev'],
    codes: ['UKR', 'UA'],
  },
  {
    iso: 'MO',
    zh: '澳门',
    flag: isoToFlag('MO'),
    zhTerms: ['澳门'],
    enTerms: ['macau', 'macao'],
    codes: ['MAC', 'MO'],
  },
  {
    iso: 'CN',
    zh: '中国',
    flag: isoToFlag('CN'),
    zhTerms: ['中国', '国内', '大陆', '回国'],
    enTerms: ['china'],
    codes: ['CHN'],
  },
];

// 单字中文简称仅在其后面紧跟数字/分隔符/结尾时匹配，避免误伤普通词语
const SINGLE_CHAR_ZH_COUNTRY: Array<{ char: string; iso: string }> = [
  { char: '美', iso: 'US' },
  { char: '日', iso: 'JP' },
  { char: '港', iso: 'HK' },
  { char: '台', iso: 'TW' },
  { char: '新', iso: 'SG' },
  { char: '韩', iso: 'KR' },
  { char: '英', iso: 'GB' },
  { char: '德', iso: 'DE' },
  { char: '法', iso: 'FR' },
  { char: '加', iso: 'CA' },
  { char: '澳', iso: 'AU' },
  { char: '荷', iso: 'NL' },
  { char: '印', iso: 'IN' },
  { char: '俄', iso: 'RU' },
];

const COUNTRY_BY_ISO = new Map<string, CountryEntry>(COUNTRY_ENTRIES.map((e) => [e.iso, e]));

const FLAG_EMOJI_RE = /[\u{1F1E6}-\u{1F1FF}]{2}/u;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function detectCountry(text: string, rawFlag: string): CountryEntry | null {
  // 1. 优先匹配中文国家/城市名（避免 🇨🇳 香港 01 被国旗覆盖）
  for (const entry of COUNTRY_ENTRIES) {
    for (const term of entry.zhTerms) {
      if (text.includes(term)) return entry;
    }
  }

  // 2. 匹配英文完整国家/城市名（词边界隔离）
  const lower = text.toLowerCase();
  for (const entry of COUNTRY_ENTRIES) {
    for (const term of entry.enTerms) {
      const re = new RegExp(`(?<![a-z])${escapeRegex(term)}(?![a-z])`, 'i');
      if (re.test(lower)) return entry;
    }
  }

  // 3. 匹配 2/3 位 ISO 国家/机场代码（严格要求前后无英文字母，支持 US01 / JP_Tokyo_03 / HK-BGP-1）
  for (const entry of COUNTRY_ENTRIES) {
    for (const code of entry.codes) {
      const re = new RegExp(`(?<![A-Za-z])${escapeRegex(code)}(?![A-Za-z])`, 'i');
      if (re.test(text)) return entry;
    }
  }

  // 4. 匹配国旗 emoji 反推国家（如 "🇺🇸 01"）
  if (rawFlag) {
    const iso = flagToIso(rawFlag);
    if (iso && COUNTRY_BY_ISO.has(iso)) {
      return COUNTRY_BY_ISO.get(iso)!;
    }
  }

  // 5. 兜底匹配单字中文简称（如 "美1"、"日02"、"港-03"）
  for (const item of SINGLE_CHAR_ZH_COUNTRY) {
    const re = new RegExp(`(?:^|[\\s\\[【(·_-])${item.char}(?=[\\d\\s_-]|$)`);
    if (re.test(text)) {
      return COUNTRY_BY_ISO.get(item.iso) ?? null;
    }
  }

  return null;
}

function extractSequenceNumber(core: string): string | null {
  // 去掉包含字母或汉字的方括号/圆括号标签（如 [VIP]、[0.5x]、[订阅B]、(原生IP)、【高速】）
  let cleaned = core
    .replace(/\[[^\]]*[A-Za-z\u4e00-\u9fff×][^\]]*\]/g, ' ')
    .replace(/【[^】]*】/g, ' ')
    .replace(/[（(][^）)]*[A-Za-z\u4e00-\u9fff×][^）)]*[）)]/g, ' ');

  // 去掉倍率标记（0.01倍 / 1.5x / x2 / ×0.5）
  cleaned = cleaned
    .replace(/[-_\s]*\d+(?:\.\d+)?\s*(?:倍|[xX×](?![A-Za-z]))/g, ' ')
    .replace(/(?<![A-Za-z0-9])[xX×]\s*\d+(?:\.\d+)?/g, ' ');

  // 去掉技术协议/带宽/年份等常见干扰数字（CN2、IPv4/6、v2、4K/8K、5G、100Mbps、1Gbps、2026）
  cleaned = cleaned
    .replace(/(?<![A-Za-z])(?:CN2|IPv[46]|v[1-9]|H2|HTTP[23]|TLS\d(?:\.\d)?|4K|8K|5G)(?![A-Za-z0-9])/gi, ' ')
    .replace(/\d+(?:\.\d+)?\s*(?:Mbps|Gbps|Kbps|MB|GB|TB|ms|M|G)(?![A-Za-z])/gi, ' ')
    .replace(/(?<!\d)\d+\.\d+(?!\d)/g, ' ')
    .replace(/(?<!\d)20\d{2}(?!\d)/g, ' ');

  // 优先取尾部数字；若序号在中间（如 "香港03-流媒体解锁"），取第一组 1~3 位数字
  const trailing = cleaned.match(/(?<!\d)(\d{1,3})\s*$/);
  const picked = trailing ? trailing[1]! : cleaned.match(/(?<!\d)(\d{1,3})(?!\d)/)?.[1] ?? null;
  if (!picked) return null;

  const num = Number.parseInt(picked, 10);
  if (!Number.isFinite(num) || num < 0) return null;
  return num < 10 ? `0${num}` : String(num);
}

/**
 * 跨订阅通用节点短名称格式化：
 * 自动识别中英文国家/城市/代码/国旗，过滤倍率与协议干扰数字，统一输出「中文国家-两位序号」（如 美国-01、日本-02、香港-03）。
 */
export function formatShortNodeName(rawName: string): FormattedNodeLabel {
  const trimmed = (rawName || '').trim();
  if (!trimmed) {
    return { flag: '', shortName: '未绑节点', withFlag: '未绑节点' };
  }

  const flagMatch = trimmed.match(FLAG_EMOJI_RE);
  const rawFlag = flagMatch ? flagMatch[0] : '';

  const withoutPrefix = trimmed
    .replace(FLAG_EMOJI_RE, '')
    .replace(/^\[手动\]\s*/i, '')
    .trim();

  // 先看 "|" / "｜" 左侧主干；若左侧识别不到国家再回退全文
  const primarySegment = withoutPrefix.split(/[|｜]/)[0]!.trim() || withoutPrefix;
  const country = detectCountry(primarySegment, rawFlag) ?? detectCountry(withoutPrefix, rawFlag);
  const seq = extractSequenceNumber(primarySegment);

  if (country) {
    const flag = country.flag || rawFlag;
    const shortName = seq ? `${country.zh}-${seq}` : country.zh;
    return {
      flag,
      shortName,
      withFlag: flag ? `${flag} ${shortName}` : shortName,
    };
  }

  // 未匹配到已知国家时（例如自定义手动代理 "公司网关"），优雅保留清洗后的简短名
  let fallback = primarySegment
    .replace(/\[[^\]]*[A-Za-z\u4e00-\u9fff×][^\]]*\]/g, ' ')
    .replace(/[-_\s]*\d+(?:\.\d+)?\s*(?:倍|[xX×](?![A-Za-z]))/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  const tailNum = fallback.match(/^([^\d-]+?)[-\s_]*(\d{1,3})$/);
  if (tailNum) {
    const base = tailNum[1]!.replace(/[-_\s]+$/g, '').trim();
    const padded = Number(tailNum[2]!) < 10 ? `0${Number(tailNum[2]!)}` : tailNum[2]!;
    fallback = base ? `${base}-${padded}` : fallback;
  }

  if (!fallback) {
    fallback = withoutPrefix.slice(0, 12) || '节点';
  } else if (fallback.length > 14) {
    fallback = fallback.slice(0, 14);
  }

  return {
    flag: rawFlag,
    shortName: fallback,
    withFlag: rawFlag ? `${rawFlag} ${fallback}` : fallback,
  };
}

export function formatAccountNodeLabel(
  account: Pick<AccountRecord, 'proxyMode' | 'boundNodeName' | 'manualProxyId'>,
  manualProxies?: Array<Pick<ManualProxyRecord, 'id' | 'name'>>,
): FormattedAccountNodeLabel {
  if (account.proxyMode === 'system') {
    return {
      flag: '',
      shortName: '系统网络',
      withFlag: '系统网络',
      rawName: '系统网络',
    };
  }

  if (account.proxyMode === 'manual') {
    const found = account.manualProxyId
      ? manualProxies?.find((m) => m.id === account.manualProxyId)
      : undefined;
    const raw = found?.name || '手动代理';
    const formatted = formatShortNodeName(raw);
    return { ...formatted, rawName: raw };
  }

  if (!account.boundNodeName) {
    return {
      flag: '',
      shortName: '未绑节点',
      withFlag: '未绑节点',
      rawName: '未绑节点',
    };
  }

  const formatted = formatShortNodeName(account.boundNodeName);
  return { ...formatted, rawName: account.boundNodeName };
}
