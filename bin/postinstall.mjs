// Source checkouts have no dist directory during npm ci.
if (process.platform === 'darwin' && process.env.npm_config_global === 'true') {
  try {
    await import('../dist/postinstall.js');
  } catch (error) {
    console.warn('LCA 登录自动启动配置失败，请运行 lca daemon autostart enable 重试。', error.message);
  }
}
