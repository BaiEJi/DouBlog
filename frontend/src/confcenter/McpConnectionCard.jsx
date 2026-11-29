export default function McpConnectionCard({ module, toast }) {
  const authorization = 'Bearer <YOUR_TOKEN>'
  const example = JSON.stringify({ mcpServers: { [module.server_name]: {
    type: 'http', url: module.endpoint, headers: { Authorization: authorization },
  } } }, null, 2)
  const vaultExample = module.key === 'vault' ? JSON.stringify({ mcpServers: { 'vault-local': {
    command: 'node',
    args: ['<DOUBLOG_PATH>/frontend/tools/run-vault-mcp.mjs'],
    env: {
      DOUBLOG_VAULT_MCP_URL: module.endpoint,
      DOUBLOG_VAULT_MCP_TOKEN: '<YOUR_TOKEN>',
      DOUBLOG_VAULT_MASTER_PASSWORD: '<YOUR_MASTER_PASSWORD>',
    },
  } } }, null, 2) : null
  const label = 'text-xs font-medium text-stone-500 dark:text-stone-400'
  async function copy(config) {
    try { await navigator.clipboard.writeText(config); toast('MCP 配置已复制') }
    catch { toast('请展开 JSON 示例后手动复制', 'error') }
  }
  return <section aria-label="MCP 接入配置" className="min-w-0 rounded-2xl border border-black/[0.07] bg-white p-5 dark:border-white/[0.07] dark:bg-white/[0.025]">
    <div className="flex items-center justify-between gap-2">
      <h2 className="text-base font-semibold">MCP 接入配置</h2>
      <button type="button" onClick={() => copy(example)} className="text-sm font-medium text-cyan-700 hover:underline dark:text-cyan-300">复制配置</button>
    </div>
    <dl className="mt-4 space-y-3">
      <div><dt className={label}>传输方式</dt><dd className="mt-1 text-sm">Streamable HTTP</dd></div>
      <div><dt className={label}>服务地址</dt>
        <dd className="mt-1 select-all break-all font-mono text-[13px]">{module.endpoint}</dd></div>
      <div><dt className={label}>认证请求头</dt>
        <dd className="mt-1 select-all break-all font-mono text-[13px]">Authorization: {authorization}</dd></div>
    </dl>
    <details className="mt-4 border-t border-black/[0.07] pt-3 text-sm dark:border-white/10">
      <summary className="w-fit cursor-pointer font-medium text-cyan-700 dark:text-cyan-300">JSON 配置示例</summary>
      <p className="my-2 leading-6 text-stone-600 dark:text-stone-300">支持 <code>mcpServers</code> 的客户端可使用以下配置，将 <code>&lt;YOUR_TOKEN&gt;</code> 替换成已签发的令牌。</p>
      <pre className="whitespace-pre-wrap rounded-lg bg-stone-100 p-3 font-mono text-xs leading-5 [overflow-wrap:anywhere] dark:bg-white/5">{example}</pre>
    </details>
    {vaultExample && <details className="mt-4 border-t border-black/[0.07] pt-3 text-sm dark:border-white/10">
      <summary className="w-fit cursor-pointer font-medium text-cyan-700 dark:text-cyan-300">密码库完整管理 · 本地 stdio</summary>
      <p className="my-2 leading-6 text-stone-600 dark:text-stone-300">
        本地 MCP 提供 10 个工具，新建分类、新建密码、查找密码和修改密码可单独调用。
        在 Agent 所在设备安装 DouBlog 前端依赖，填入项目路径、密码库令牌和主密码。
      </p>
      <button type="button" onClick={() => copy(vaultExample)}
        className="mb-2 text-sm font-medium text-cyan-700 hover:underline dark:text-cyan-300">复制本地配置</button>
      <pre className="whitespace-pre-wrap rounded-lg bg-stone-100 p-3 font-mono text-xs leading-5 [overflow-wrap:anywhere] dark:bg-white/5">{vaultExample}</pre>
    </details>}
    {vaultExample && <p className="mt-3 text-sm leading-6 text-stone-600 dark:text-stone-300">
      密码库初始化后，开启「添加密码」并使用上方 HTTP 配置。调用只需模块令牌。
    </p>}
  </section>
}
