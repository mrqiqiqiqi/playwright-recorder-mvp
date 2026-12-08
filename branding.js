'use strict';
/**
 * branding.js — 品牌与联系信息配置
 *
 * 企业名称、产品名、支持信息、应用标识、本机数据目录名都不写死在代码里，统一从程序目录下的
 * branding.json 读取。该文件按部署环境单独提供、不入库（样例见 branding.example.json）；
 * 缺少文件或字段时使用下面的中性缺省值，程序照常运行。
 *
 * 字段：
 *   appName      产品显示名：窗口标题、菜单、上传描述
 *   companyName  企业名称：需要单独署名的位置（如应用版权）
 *   supportText  界面底部的技术支持信息
 *   bundleId     应用标识（反向域名）：macOS 应用标识，也用作钥匙串服务名前缀
 *   dataDirName  本机数据目录名：登录凭据、内嵌浏览器缓存所在的文件夹
 *
 * 用法：
 *   const { loadBranding } = require('./branding.js'); const brand = loadBranding(__dirname);
 *   命令行取值（打包脚本用）：node branding.js appName <程序目录>
 */
const fs = require('fs');
const path = require('path');

const DEFAULT_BRANDING = {
  appName: '数字员工任务录制器',
  companyName: '',
  supportText: 'IT部提供技术支持。使用过程出现兼容/异常请联系管理员。',
  bundleId: 'com.example.task-recorder',
  dataDirName: 'TaskRecorder',
};

function loadBranding(projectDir) {
  const out = Object.assign({}, DEFAULT_BRANDING);
  let cfg = null;
  try {
    // 与 config.json 同一规则：容忍手写的 // 注释行
    cfg = JSON.parse(fs.readFileSync(path.join(projectDir || __dirname, 'branding.json'), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
  } catch {
    return out; // 没有配置文件或不是合法 JSON：全部用缺省值
  }
  for (const key of Object.keys(DEFAULT_BRANDING)) {
    const v = cfg && cfg[key];
    if (typeof v === 'string' && v.trim()) out[key] = v.trim();
  }
  // 目录名和标识会进入文件路径与系统登记：格式不对时退回缺省值，避免配置笔误破坏程序
  if (!/^[\w.-]{1,64}$/.test(out.dataDirName)) out.dataDirName = DEFAULT_BRANDING.dataDirName;
  if (!/^[A-Za-z0-9.-]{1,120}$/.test(out.bundleId)) out.bundleId = DEFAULT_BRANDING.bundleId;
  for (const key of ['appName', 'companyName', 'supportText']) out[key] = out[key].slice(0, 120);
  return out;
}

module.exports = { DEFAULT_BRANDING, loadBranding };

if (require.main === module) {
  const brand = loadBranding(process.argv[3] || process.cwd());
  const key = process.argv[2];
  if (key && Object.prototype.hasOwnProperty.call(brand, key)) process.stdout.write(brand[key]);
  else process.stdout.write(JSON.stringify(brand, null, 2) + '\n');
}
