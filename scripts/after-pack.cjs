const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;

  const appName = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${appName}.app`);
  const binDir = path.join(appPath, 'Contents', 'Resources', 'bin');
  const mihomoPath = path.join(binDir, 'mihomo');

  if (!fs.existsSync(mihomoPath)) {
    throw new Error(`[after-pack] Missing bundled mihomo binary at ${mihomoPath}`);
  }

  fs.chmodSync(mihomoPath, 0o755);

  for (const scriptName of ['muse.mjs', 'muse-follow.mjs']) {
    const scriptPath = path.join(binDir, scriptName);
    if (!fs.existsSync(scriptPath)) {
      throw new Error(`[after-pack] Missing bundled CLI script at ${scriptPath}`);
    }
    fs.chmodSync(scriptPath, 0o755);
  }

  // If no external Apple Developer ID cert is configured, apply ad-hoc signature to mihomo and the app bundle
  if (!process.env.CSC_LINK && !process.env.CSC_NAME) {
    execFileSync('codesign', ['--force', '--sign', '-', mihomoPath], { stdio: 'inherit' });
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });
  }
};
