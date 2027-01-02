import { describe, expect, it } from 'vitest';
import { decodeBase32, generateTotpCode, totpSecondsRemaining } from '../../src/main/browser/totp';
import {
  classifyVerificationStep,
  extractAcalmsToken,
  extractInboxOtpSnapshotFromText,
  extractLoginCodes,
  extractRawTotpSecret,
  extractTotpSecretFromUrl,
  inferDefaultInboxUrlForEmail,
  isTempMailPlusUrl,
  isXmmailApiUrl,
  isYich9CodeUrl,
  maskEmail,
  matchAccountByTargetHint,
  museOtpImportKey,
  normalizeBase32Secret,
  otpRetryDelayMs,
  parseMuseBatchOtp,
  pickFreshCode,
  pickFreshInboxCode,
  planOtpBatchTargets,
  shouldAutoRetryOtp,
} from '../../src/shared/museBatchImport';

describe('museBatchImport parser & OTP extraction helpers', () => {
  it('parses diverse separators, skips comments/blank lines, and rejects invalid/duplicate entries', () => {
    const input = [
      '\uFEFF# comment line',
      '// another comment',
      '',
      'alpha@example.com | https://generator.email/alpha@example.com',
      'beta@example.com----https://generator.email/beta@example.com',
      'gamma@example.com\thttps://mail.example.org/inbox/gamma',
      'delta@example.com, https://mail.example.org/my--inbox/delta',
      'epsilon@example.com----https://portal.example.org/a/epsilon@example.com----80CJ65----【登录必看教程】',
      '账号：zeta@example.com----验证码网址：https://portal.example.org/a/zeta@example.com----【教程】',
      'xmmail@example.com----http://192.0.2.10:8080/api/mail/abc-123',
      'ALPHA@example.com | https://generator.email/dup',
      'bad-email | https://generator.email/x',
      'noinbox@example.com',
      'credurl@example.com | https://user:pass@example.com/inbox',
      'ssrf@example.com | https://127.0.0.1:8443/inbox',
      'lan@example.com | http://192.168.1.5:8080/inbox',
    ].join('\n');

    const { items, errors } = parseMuseBatchOtp(input);
    expect(items).toHaveLength(7);
    expect(items.map((i) => i.email)).toEqual([
      'alpha@example.com',
      'beta@example.com',
      'gamma@example.com',
      'delta@example.com',
      'epsilon@example.com',
      'zeta@example.com',
      'xmmail@example.com',
    ]);
    expect(items[3]?.inboxUrl).toBe('https://mail.example.org/my--inbox/delta');
    expect(items[4]?.inboxUrl).toBe('https://portal.example.org/a/epsilon@example.com');
    expect(items[5]?.inboxUrl).toBe('https://portal.example.org/a/zeta@example.com');
    expect(items[5]?.targetHint).toBeUndefined();
    expect(items[6]?.inboxUrl).toBe('http://192.0.2.10:8080/api/mail/abc-123');
    expect(errors).toEqual([
      { line: 11, reason: 'duplicate' },
      { line: 12, reason: 'bad-email' },
      { line: 13, reason: 'missing-inbox' },
      { line: 14, reason: 'bad-url' },
      { line: 15, reason: 'bad-url' },
      { line: 16, reason: 'bad-url' },
    ]);
  });

  it('masks emails without leaking full local parts', () => {
    expect(maskEmail('alice.smith@example.com')).toBe('ali***@example.com');
    expect(maskEmail('ab@x.io')).toBe('ab***@x.io');
  });

  it('extracts 6-digit login codes across languages and picks strictly fresh codes', () => {
    const inboxBefore = 'Use code 112233 to log in to Meta.\n您的验证码：445566';
    const beforeCodes = extractLoginCodes(inboxBefore);
    expect(beforeCodes).toEqual(['112233', '445566']);
    expect(pickFreshCode(beforeCodes, beforeCodes)).toBeUndefined();

    const inboxAfter = '987654 is your Meta login code\n' + inboxBefore;
    const afterCodes = extractLoginCodes(inboxAfter);
    expect(afterCodes[0]).toBe('987654');
    expect(pickFreshCode(beforeCodes, afterCodes)).toBe('987654');

    // Supports Chinese temp-mail portal layout with spaced digits or longer caption before the code
    const portalText =
      '已读取最新验证码，请核对邮件时间\n0 8 9 8 3 9\n一键复制验证码\n验证码: 089839 | 取码时间: 2026/12/29 06:54:58';
    expect(extractLoginCodes(portalText)).toEqual(['089839']);

    // TempMail.Plus detection and email|password|url parsing
    expect(isTempMailPlusUrl('https://tempmail.plus/')).toBe(true);
    expect(isTempMailPlusUrl('https://tempmail.plus/en/#!')).toBe(true);
    expect(isTempMailPlusUrl('https://xingxuanai.shop/a/x@mailto.plus')).toBe(false);
    const tmParsed = parseMuseBatchOtp('demo.user@fexpost.com|DemoPass#2026!|https://tempmail.plus/');
    expect(tmParsed.errors).toEqual([]);
    expect(tmParsed.items[0]).toMatchObject({
      email: 'demo.user@fexpost.com',
      inboxUrl: 'https://tempmail.plus/',
    });

    // Meta reuses the exact same 6-digit OTP code across back-to-back emails:
    // marker-aware picker ignores stale mail_ids and immediately accepts a new mail_id carrying the same code
    const tmBefore = {
      codes: ['606722'],
      entries: [{ code: '606722', marker: 'tm:2402459266:606722' }],
    };
    expect(pickFreshInboxCode(tmBefore, tmBefore)).toBeUndefined();
    const tmAfterSameCode = {
      codes: ['606722'],
      entries: [
        { code: '606722', marker: 'tm:2402472662:606722' },
        { code: '606722', marker: 'tm:2402459266:606722' },
      ],
    };
    expect(pickFreshInboxCode(tmBefore, tmAfterSameCode)).toBe('606722');

    // Portal with 邮件时间: 取码时间 ticking alone does NOT false-trigger, while new 邮件时间 with same code DOES trigger
    const snap1 = extractInboxOtpSnapshotFromText(
      '0 8 9 8 3 9\n邮件时间: 2026/12/29 00:54:32\n验证码: 089839 | 取码时间: 2026/12/29 06:54:58',
      ['089839'],
    );
    const snap1PollAgain = extractInboxOtpSnapshotFromText(
      '0 8 9 8 3 9\n邮件时间: 2026/12/29 00:54:32\n验证码: 089839 | 取码时间: 2026/12/29 06:55:03',
      ['089839'],
    );
    expect(pickFreshInboxCode(snap1, snap1PollAgain)).toBeUndefined();
    const snap2NewMailSameCode = extractInboxOtpSnapshotFromText(
      '0 8 9 8 3 9\n邮件时间: 2026/12/29 06:55:10\n验证码: 089839 | 取码时间: 2026/12/29 06:55:12',
      ['089839'],
    );
    expect(pickFreshInboxCode(snap1, snap2NewMailSameCode)).toBe('089839');
  });

  it('applies retry policy cleanly (never auto-retries needs-human, proxy-blocked, or cancelled)', () => {
    expect(shouldAutoRetryOtp('code-timeout', 1)).toBe(true);
    expect(shouldAutoRetryOtp('code-timeout', 3)).toBe(false);
    expect(shouldAutoRetryOtp('needs-human', 1)).toBe(false);
    expect(shouldAutoRetryOtp('proxy-blocked', 1)).toBe(false);
    expect(shouldAutoRetryOtp('cancelled', 1)).toBe(false);
    expect(otpRetryDelayMs(1, () => 0)).toBe(4_000);
    expect(otpRetryDelayMs(2, () => 0)).toBe(8_000);
  });

  it('produces deterministic non-reversible import keys independent of email case', async () => {
    const k1 = await museOtpImportKey('Alice@Example.com');
    const k2 = await museOtpImportKey('  alice@example.com ');
    expect(k1).toBe(k2);
    expect(k1).toMatch(/^[0-9a-f]{32}$/);
    expect(k1).not.toContain('alice');
  });

  it('parses optional 3-column slot hints and plans automatic in-place overwrite vs gap-filling create', () => {
    const text = [
      'Muse-05 | repl05@example.com | https://generator.email/repl05@example.com',
      '02 | repl02@example.com | https://generator.email/repl02@example.com',
      'expired01@example.com | https://generator.email/expired01@example.com',
      'healthy04@example.com | https://generator.email/healthy04@example.com',
      'brandnew@example.com | https://generator.email/brandnew@example.com',
    ].join('\n');

    const { items, errors } = parseMuseBatchOtp(text);
    expect(errors).toEqual([]);
    expect(items[0]?.targetHint).toBe('Muse-05');
    expect(items[1]?.targetHint).toBe('02');
    expect(items[2]?.targetHint).toBeUndefined();

    // Note: Muse-03 was deleted -> gap should be filled first!
    const accounts = [
      { id: 'id-1', name: 'Muse-01' },
      { id: 'id-2', name: 'Muse-02' },
      { id: 'id-4', name: 'Muse-04' },
      { id: 'id-5', name: 'Muse-05' },
    ];
    expect(matchAccountByTargetHint('05', accounts)?.id).toBe('id-5');
    expect(matchAccountByTargetHint('Muse-02', accounts)?.id).toBe('id-2');

    const plan = planOtpBatchTargets({
      items,
      importKeys: ['k-r5', 'k-r2', 'k-exp1', 'k-ok4', 'k-new'],
      accounts,
      importedOtpBindings: {
        'k-exp1': 'id-1',
        'k-ok4': 'id-4',
      },
      expiredAccountIds: new Set(['id-1']),
      namingMode: 'sequence',
      prefix: 'Muse-',
      overwriteHealthySameEmail: false,
      replaceExpiredSlots: false,
    });

    expect(plan[0]).toMatchObject({ action: 'overwrite', targetAccountId: 'id-5', accountName: 'Muse-05', matchReason: 'explicit-slot' });
    expect(plan[1]).toMatchObject({ action: 'overwrite', targetAccountId: 'id-2', accountName: 'Muse-02', matchReason: 'explicit-slot' });
    // Expired same-email auto-overwrites its exact original slot!
    expect(plan[2]).toMatchObject({ action: 'overwrite', targetAccountId: 'id-1', accountName: 'Muse-01', matchReason: 'same-email-expired' });
    // Healthy same-email is skipped unless forced
    expect(plan[3]).toMatchObject({ action: 'skip', targetAccountId: 'id-4', accountName: 'Muse-04', matchReason: 'same-email-healthy' });
    // Deleted slot gap Muse-03 is automatically filled first!
    expect(plan[4]).toMatchObject({ action: 'create', accountName: 'Muse-03', matchReason: 'create-new' });
  });

  it('parses verbatim multi-format supplier lists (xingxuan, tempmail.plus, acalms, XMmail HTTP, yich9) while skipping tutorials and invite lines', () => {
    expect(extractAcalmsToken('https://redeem.acalms.com/a/DemoToken0123456789ABCDEFabcdef0123456789AB')).toBe(
      'DemoToken0123456789ABCDEFabcdef0123456789AB',
    );
    expect(extractAcalmsToken('https://xingxuan.si/a/foo@mailto.plus')).toBeNull();
    expect(isYich9CodeUrl('https://code.yich9.com/')).toBe(true);
    expect(isYich9CodeUrl('https://tempmail.plus/')).toBe(false);
    expect(isXmmailApiUrl('http://192.0.2.10:8080/api/mail/11111111-2222-3333-4444-555555555555')).toBe(true);
    expect(isXmmailApiUrl('https://tempmail.plus/')).toBe(false);

    const verbatim = [
      '==============================',
      '【Muse 成品号使用教程】登录地址：https://muse.ai/login',
      '【2FA 获取网址】https://2fa.example.org/2fa',
      '1、打开邮箱网址，输入邮箱获取验证码',
      'user1@mailto.plus----https://xingxuan.si/a/user1@mailto.plus----ABC123----【教程】https://muse.ai/',
      'user2@fexpost.com|P@ssw0rd!|https://tempmail.plus/en/#!',
      'user3@fexbox.org----https://redeem.acalms.com/a/DemoToken0123456789ABCDEFabcdef0123456789AB',
      'user4@xmail.test----http://192.0.2.10:8080/api/mail/11111111-2222-3333-4444-555555555555',
      'user5@yich.test | https://code.yich9.com/',
      '邀请码: MUSE-INVITE-9999',
      'inviteonly@hotmail.com----Pass123----INVITE-ONLY',
    ].join('\n');

    const res = parseMuseBatchOtp(verbatim);
    expect(res.items).toHaveLength(5);
    expect(res.items.map((x) => [x.email, x.inboxUrl])).toEqual([
      ['user1@mailto.plus', 'https://xingxuan.si/a/user1@mailto.plus'],
      ['user2@fexpost.com', 'https://tempmail.plus/en/#!'],
      ['user3@fexbox.org', 'https://redeem.acalms.com/a/DemoToken0123456789ABCDEFabcdef0123456789AB'],
      ['user4@xmail.test', 'http://192.0.2.10:8080/api/mail/11111111-2222-3333-4444-555555555555'],
      ['user5@yich.test', 'https://code.yich9.com/'],
    ]);
    expect(res.skippedProseLines).toBe(5);
    expect(res.errors).toEqual([{ line: 11, reason: 'missing-inbox' }]);
  });

  it('parses email + password + 2FA formats (2fa.show, 2fa.live, otpauth, raw Base32) with leading/trailing hyphen passwords and no auto-inbox hijack', () => {
    // 严格使用合成测试凭据与 RFC 公开测试密钥
    const input = [
      // 固定 4 连字符 `----` 分隔，密码本身以 `-` 开头导致拼出 `-----`（5 连字符）
      'demo01@merepost.com------Fake$Pass=2027^Test----https://2fa.show/2fa/JBSWY3DPEHPK3PXP',
      'demo01b@merepost.com-----Fake$Pass=2027^T----https://2fa.show/2fa/JBSWY3DPEHPK3PXP',
      // 密码本身以 `-` 结尾导致后方拼出 `-----`
      'demo01c@merepost.com----Fake$Pass=2027^T-----https://2fa.show/2fa/JBSWY3DPEHPK3PXP',
      // 两侧都是 5 连字符（无独立 4 连字符）时按 5 连字符分隔符切分
      'demo01d@example.com-----PlainPass2027-----https://2fa.show/2fa/JBSWY3DPEHPK3PXP',
      'Muse-08 | demo02@gmail.com | Pass,With;Semi--Dash! | https://2fa.live/tok/GEZDGNBVGY3TQOJQ',
      'demo03@example.org----MySecret#99----otpauth://totp/Meta:demo03@example.org?secret=JBSWY3DPEHPK3PXP&issuer=Meta',
      'demo04@example.net | Str0ng!Pass | JBSW Y3DP EHPK 3PXP',
      '账号：demo05@fexpost.com----密码：Abc$1234----2FA：GEZDGNBVGY3TQOJQ----https://xingxuan.si/a/demo05@fexpost.com',
      'demo06@example.com----https://2fa.show/2fa/JBSWY3DPEHPK3PXP----PassAfter2fa!1',
      'only2fa@gmail.com----https://2fa.show/2fa/JBSWY3DPEHPK3PXP',
    ].join('\n');

    const { items, errors } = parseMuseBatchOtp(input);
    expect(items).toHaveLength(9);

    // 1) 4 连字符分隔下，密码以 `--` 或 `-` 开头/结尾均完整保留，且绝不自动挂 tempmail.plus 干扰密码+2FA 登录
    expect(items[0]).toMatchObject({
      email: 'demo01@merepost.com',
      password: '--Fake$Pass=2027^Test',
      totpSecret: 'JBSWY3DPEHPK3PXP',
    });
    expect(items[0]?.inboxUrl).toBeUndefined();

    expect(items[1]).toMatchObject({
      email: 'demo01b@merepost.com',
      password: '-Fake$Pass=2027^T',
      totpSecret: 'JBSWY3DPEHPK3PXP',
    });
    expect(items[1]?.inboxUrl).toBeUndefined();

    expect(items[2]).toMatchObject({
      email: 'demo01c@merepost.com',
      password: 'Fake$Pass=2027^T-',
      totpSecret: 'JBSWY3DPEHPK3PXP',
    });
    expect(items[2]?.inboxUrl).toBeUndefined();

    expect(items[3]).toMatchObject({
      email: 'demo01d@example.com',
      password: 'PlainPass2027',
      totpSecret: 'JBSWY3DPEHPK3PXP',
    });
    expect(items[3]?.inboxUrl).toBeUndefined();

    // 2) 非 TempMail 域名无收件箱链接但有密码+2FA：直接通过，并保留行首槽位提示与密码中的逗号/分号/双连字符
    expect(items[4]).toMatchObject({
      targetHint: 'Muse-08',
      email: 'demo02@gmail.com',
      password: 'Pass,With;Semi--Dash!',
      totpSecret: 'GEZDGNBVGY3TQOJQ',
    });
    expect(items[4]?.inboxUrl).toBeUndefined();

    // 3) otpauth://totp URI
    expect(items[5]).toMatchObject({
      email: 'demo03@example.org',
      password: 'MySecret#99',
      totpSecret: 'JBSWY3DPEHPK3PXP',
    });
    expect(items[5]?.inboxUrl).toBeUndefined();

    // 4) 带空格分组的原始 Base32 密钥
    expect(items[6]).toMatchObject({
      email: 'demo04@example.net',
      password: 'Str0ng!Pass',
      totpSecret: 'JBSWY3DPEHPK3PXP',
    });

    // 5) 带中文标签且同时提供 2FA 与显式收件箱链接
    expect(items[7]).toMatchObject({
      email: 'demo05@fexpost.com',
      password: 'Abc$1234',
      totpSecret: 'GEZDGNBVGY3TQOJQ',
      inboxUrl: 'https://xingxuan.si/a/demo05@fexpost.com',
    });

    // 6) 2FA 链接在密码前也正常识别
    expect(items[8]).toMatchObject({
      email: 'demo06@example.com',
      password: 'PassAfter2fa!1',
      totpSecret: 'JBSWY3DPEHPK3PXP',
    });

    // 7) 既无收件箱又缺密码的残缺 2FA 行被拒绝
    expect(errors).toEqual([{ line: 10, reason: 'missing-inbox' }]);

    expect(inferDefaultInboxUrlForEmail('a@merepost.com')).toBe('https://tempmail.plus/');
    expect(inferDefaultInboxUrlForEmail('a@gmail.com')).toBeUndefined();
    expect(normalizeBase32Secret('jbsw-y3dp ehpk 3pxp===')).toBe('JBSWY3DPEHPK3PXP');
    expect(normalizeBase32Secret('SHORT123')).toBeNull();
    expect(extractTotpSecretFromUrl('https://2fa.show/2fa/JBSWY3DPEHPK3PXP')).toBe('JBSWY3DPEHPK3PXP');
    expect(extractTotpSecretFromUrl('https://2fa.example.org/2fa')).toBeNull();
    expect(extractRawTotpSecret('INVITE-ONLY')).toBeNull();
    expect(extractRawTotpSecret('MyMixedCasePass12345')).toBeNull();
    expect(extractRawTotpSecret('JBSWY3DPEHPK3PXP')).toBe('JBSWY3DPEHPK3PXP');

    // 凭证类失败不自动重试
    expect(shouldAutoRetryOtp('password-rejected', 1)).toBe(false);
    expect(shouldAutoRetryOtp('missing-password', 1)).toBe(false);
    expect(shouldAutoRetryOtp('missing-totp', 1)).toBe(false);
    expect(shouldAutoRetryOtp('totp-rejected', 1)).toBe(false);
    expect(shouldAutoRetryOtp('missing-inbox', 1)).toBe(false);
  });

  it('computes RFC 6238 SHA-1 TOTP codes strictly locally without network access', () => {
    // RFC 6238 Appendix B 标准测试密钥（ASCII "12345678901234567890" 的 Base32 编码）
    const rfcSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    expect(decodeBase32(rfcSecret).toString('ascii')).toBe('12345678901234567890');
    expect(generateTotpCode(rfcSecret, 59 * 1000)).toBe('287082');
    expect(generateTotpCode(rfcSecret, 1111111109 * 1000)).toBe('081804');
    expect(generateTotpCode(rfcSecret, 1234567890 * 1000)).toBe('005924');
    expect(generateTotpCode(rfcSecret, 2000000000 * 1000)).toBe('279037');
    expect(totpSecondsRemaining(0)).toBe(30);
    expect(totpSecondsRemaining(29_000)).toBe(1);
    expect(totpSecondsRemaining(30_000)).toBe(30);
  });

  it('classifies multilingual 2FA authenticator vs email OTP verification screens accurately', () => {
    expect(
      classifyVerificationStep(
        'https://auth.meta.com/two_step_verification/ enter the 6-digit code from your authentication app',
        { hasTotpSecret: true, hasInboxUrl: true, passwordSubmitted: true },
      ),
    ).toBe('totp');
    expect(
      classifyVerificationStep('请输入身份验证器应用生成的 6 位代码', {
        hasTotpSecret: true,
        hasInboxUrl: true,
        passwordSubmitted: true,
      }),
    ).toBe('totp');
    expect(
      classifyVerificationStep(
        '前往你的身份验证应用\n通过你设置的双重验证应用（例如 Duo Mobile 或 Google 身份验证器）为这个账户输入 6 位数验证码。',
        { hasTotpSecret: true, hasInboxUrl: false, passwordSubmitted: true },
      ),
    ).toBe('totp');
    expect(
      classifyVerificationStep(
        '输入安全码并登录\n如需登录，请输入我们发送到demo01@merepost.com的安全码。重发安全码\n下一步\n改为使用密码',
        { hasTotpSecret: true, hasInboxUrl: false, passwordSubmitted: false },
      ),
    ).toBe('email');
    expect(
      classifyVerificationStep('認証アプリで生成された 6 桁のコードを入力してください', {
        hasTotpSecret: true,
        hasInboxUrl: true,
      }),
    ).toBe('totp');
    expect(
      classifyVerificationStep('We sent a 6-digit code to demo01@merepost.com. Check your email.', {
        hasTotpSecret: true,
        hasInboxUrl: true,
      }),
    ).toBe('email');
    expect(
      classifyVerificationStep('我们已将 6 位验证码发送至你的邮箱，请查看收件箱', {
        hasTotpSecret: true,
        hasInboxUrl: true,
      }),
    ).toBe('email');
    // 文案模糊时：提交过密码且持有 2FA 密钥优先走 TOTP
    expect(
      classifyVerificationStep('Enter 6-digit code', {
        hasTotpSecret: true,
        hasInboxUrl: true,
        passwordSubmitted: true,
      }),
    ).toBe('totp');
    // 仅有邮箱接码能力时走 email
    expect(
      classifyVerificationStep('Enter 6-digit code', {
        hasTotpSecret: false,
        hasInboxUrl: true,
        passwordSubmitted: false,
      }),
    ).toBe('email');
  });
});
