'use strict';
/**
 * mac/app/render-info-plist.js — 用 branding 配置渲染 macOS 应用的 Info.plist
 *
 * 应用名、应用标识、版权信息不写死在模板里：打包时按部署环境的 branding.json 填入
 * （没有该文件时用 branding.js 里的中性缺省值）。版权信息 = 企业名称 + 支持信息。
 *
 * 用法：node mac/app/render-info-plist.js <模板文件> <程序目录> <输出文件> [可执行文件名]
 */
const fs = require('fs');
const { loadBranding } = require('../../branding.js');

function xmlEscape(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function render(template, brand, executable) {
  const copyright = [brand.companyName, brand.supportText].filter(Boolean).join(' ');
  return template
    .replace(/@EXECUTABLE@/g, xmlEscape(executable))
    .replace(/@BUNDLE_ID@/g, xmlEscape(brand.bundleId))
    .replace(/@APP_NAME@/g, xmlEscape(brand.appName))
    .replace(/@COPYRIGHT@/g, xmlEscape(copyright));
}

module.exports = { render, xmlEscape };

if (require.main === module) {
  const [templateFile, projectDir, outFile, executable] = process.argv.slice(2);
  if (!templateFile || !projectDir || !outFile) {
    console.error('用法：node mac/app/render-info-plist.js <模板文件> <程序目录> <输出文件> [可执行文件名]');
    process.exit(2);
  }
  const out = render(fs.readFileSync(templateFile, 'utf8'), loadBranding(projectDir), executable || 'TaskRecorder');
  fs.writeFileSync(outFile, out, 'utf8');
}
