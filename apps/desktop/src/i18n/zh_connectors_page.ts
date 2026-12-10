import type { Translations } from './types'
import { zhConnectorAccounts } from './zh_connector_accounts'

export const zhConnectorsPage: Translations['connectorsPage'] = {
  title: '连接器',
  searchPlaceholder: count => `搜索 ${count} 个应用`,
  filterCategory: '分类',
  categoryAll: '全部分类',
  uncategorised: '未分类',
  residencyLocal: '位于本机',
  segment: {
    all: '全部',
    available: '可用',
    connected: '已连接',
    off: '已关闭'
  },
  group: {
    connected: '已连接',
    connectedNote: '异常连接优先显示。',
    available: '可用',
    off: '已关闭',
    offNote: '登录状态仍会保留。'
  },
  card: {
    kindManaged: '托管',
    kindCustom: 'MCP · 自定义',
    kindPlugin: plugin => `MCP · 插件 ${plugin}`,
    inCatalog: '位于 Hermes 目录中',
    open: name => `打开 ${name}`,
    turnServerOn: name => `开启 ${name}`,
    turnServerOff: name => `关闭 ${name}`,
    state: {
      accessExpired: '授权已过期',
      available: '可用',
      connected: '已连接',
      connecting: '连接中',
      connectionUnknown: '状态未知',
      couldNotConnect: '无法连接',
      offByYourOrganisation: '已被组织禁用',
      offForYou: '已为你关闭',
      serverConnecting: '正在连接…',
      serverError: '错误',
      serverNeedsAuth: '需要身份认证',
      serverOff: '已关闭',
      serverOn: '已开启',
      serverOnUnused: '已开启，尚未使用'
    },
    fact: {
      tools: count => `${count} 个工具`,
      toolsOff: count => `${count} 个工具已关闭`,
      toolsOn: count => `${count} 个工具已开启`,
      toolsSomeOn: (total, on) => `共 ${total} 个工具，已开启 ${on} 个`
    },
    verb: {
      authenticate: '进行认证',
      connect: '连接',
      openLogs: '打开日志',
      reconnect: '重新连接',
      stopWaiting: '停止等待',
      tryAgain: '重试',
      turnBackOn: '重新开启'
    },
    reason: {
      finishSignIn: '请在浏览器中完成登录。',
      reconnect: '请重新连接以继续使用此应用。',
      serverError: '服务器拒绝了连接。',
      serverNeedsAuth: '请登录以允许此服务器响应。'
    }
  },
  page: {
    loading: '正在读取目录与本机服务器',
    emptyTitle: '这里还没有应用。添加本机服务器即可开始使用。',
    noMatchTitle: '没有匹配的应用',
    noMatchBody: '未找到匹配项。你可以接入自己的 MCP 服务器来添加。',
    clearSearch: '清除搜索',
    hostedFailedTitle: '无法访问托管应用。',
    hostedFailedBody: '本机上的服务器未受影响且仍在正常运行，没有任何服务被关闭。',
    retry: '重试',
    matchesElsewhere: count => `其他分组中还有 ${count} 个匹配项。`,
    showAllMatches: '显示全部匹配项',
    segmentNoMatch: segment => `「${segment}」中没有匹配项，已为你显示全部匹配结果。`,
    freeTierNote: '在登录之前，连接仅保存在本机。',
    signInLine: '登录 Nous 即可使用托管应用。',
    signIn: '登录',
    managedUnavailable: '当前账号暂不支持托管应用。',
    writeFailed: '更改未能保存。',
    refreshFailed: '工具列表未能刷新。',
    disconnectNoAccount: 'Hermes 在此没有可断开的账号，请刷新页面后重试。',
    disconnectRefused: 'Nous 暂时无法移除此登录态。请先用开关关闭该应用，或稍后再试。'
  },
  add: {
    action: '添加自定义连接',
    title: '连接到自定义 MCP',
    hint: '将在本机 mcp.json 中新增一条配置',
    pasteLabel: '粘贴启动命令或配置片段',
    pastePlaceholder: 'npx -y @modelcontextprotocol/server-filesystem /path/to/dir',
    pasteNoMatch: '未能从中识别出服务器配置，请改用下方表单填写。',
    name: '名称',
    nameTaken: '该名称已被使用。',
    type: '类型',
    typeStdio: 'STDIO',
    typeHttp: 'Streamable HTTP',
    command: '启动命令',
    args: '参数',
    addArg: '+ 添加参数',
    envVars: '环境变量',
    addEnvVar: '+ 添加环境变量',
    passthrough: '透传环境变量',
    addPassthrough: '+ 添加变量',
    cwd: '工作目录',
    url: 'URL',
    headers: '请求头',
    addHeader: '+ 添加请求头',
    auth: '认证方式',
    authNone: '无',
    authOauth: 'OAuth',
    authBearer: 'Bearer 令牌',
    keyPlaceholder: '键名',
    valuePlaceholder: '值',
    removeRow: '删除此行',
    editJson: '编辑 mcp.json',
    saveFailed: '服务器未能保存。'
  },
  dialog: {
    disconnect: '断开连接',
    disconnectTitle: name => `确定断开 ${name}？`,
    disconnectBody: 'Hermes 将不再代表此账号操作，随时可以重新连接。',
    menuRefreshTools: '刷新工具',
    moreActions: '更多操作',
    removeServerTitle: name => `确定移除 ${name}？`,
    removeServerBody: '该条目会从本机 mcp.json 中删除，其他文件不受影响。',
    appSwitch: name => `允许 Hermes 使用 ${name}`,
    providedByPlugin: plugin => `由插件 ${plugin} 提供`,
    openPlugins: '打开插件标签页',
    nousLine: 'Nous 应用跟随您的账号，而非单个配置档案。',
    rulesReadOnly: '当前无法修改规则。',
    rulesAppOff: name => `请先开启 ${name} 以修改其工具权限。`,
    rulesSignIn: '请登录以修改 Hermes 在此处的权限。',
    orgNote: count => `您的组织已关闭其中 ${count} 个工具。`,
    orgLink: '打开连接器管理后台',
    connectEnded: '登录未能完成。',
    connectOpenAgain: '重新打开链接',
    tokensPerCall: '每次调用 Token 数',
    usesPerMonth: '近 30 天调用次数',
    advanced: '高级',
    advancedHint: 'mcp.json 配置项与日志'
  },
  accounts: zhConnectorAccounts,
  tools: {
    title: '工具',
    summaryTitle: name => `Hermes 可对 ${name} 执行的操作`,
    summaryPreviewTitle: name => `连接后 Hermes 可对 ${name} 执行的操作`,
    summaryCount: count => `${count} 个工具`,
    summaryAllTools: '全部工具',
    summaryOther: '其他',
    allToolsSwitch: '开启或关闭全部工具',
    summaryAllOn: '全部开启',
    summarySomeOn: (on, total) => `已开启 ${on} / ${total}`,
    summaryOff: '已关闭',
    showAllTools: count => `显示全部 ${count} 个工具`,
    showSummary: '显示摘要',
    facetSwitch: facet => `开启或关闭「${facet}」类工具`,
    moreHints: count => `+${count}`,
    staleSignIn: '请登录以读取最新工具列表。',
    searchCountPlaceholder: count => `搜索 ${count} 个工具`,
    toolList: name => `${name} 工具`,
    categorySelect: count => `${count} 个分类`,
    showDeprecated: count => `显示 ${count} 个已弃用工具`,
    hideDeprecated: count => `隐藏 ${count} 个已弃用工具`,
    quickReadOnly: '仅只读',
    quickNoDestructive: '关闭破坏性操作',
    quickEverythingOn: '全部开启',
    lockedHint: '已被组织关闭',
    turnToolOn: tool => `开启 ${tool}`,
    turnToolOff: tool => `关闭 ${tool}`,
    showDetails: tool => `查看 ${tool} 的用途`,
    hideDetails: tool => `隐藏 ${tool} 的用途`,
    noMatch: '没有符合当前筛选条件的工具。',
    loading: '正在读取工具列表',
    unavailableLine: '工具列表暂不可用。',
    needsAuthTitle: name => `请登录 ${name} 以读取其工具。`,
    needsAuthBody: '登录凭证仅保存在本机，不会上传到任何地方。',
    retry: '重试',
    goneTitle: name => `${name} 已从目录中下架。`,
    goneBody: 'Hermes 无法再调用它。该条目会保留到你手动移除，避免静默消失。',
    remove: '移除',
    offTitle: name => `${name} 已关闭。`,
    offBody: '请先通过上方开关开启它，以查看其提供的工具。',
    signedOutTitle: '请登录 Nous 以读取工具列表。',
    signedOutBody: '你本机上的服务器不受影响。',
    conflictTitle: '在你编辑期间，其他人修改了这条规则。',
    conflictBody: (theyOff, theyOn) => {
      const they = [
        theyOff > 0 ? `关闭了你开启的 ${theyOff} 个工具` : '',
        theyOn > 0 ? `保留开启了你关闭的 ${theyOn} 个工具` : ''
      ].filter(Boolean)

      return `${they.length > 0 ? `对方${they.join('，并')}。` : ''}你的修改仍保留在页面上，尚未写入。`
    },
    conflictReload: '重新加载对方版本',
    conflictSave: '覆盖保存我的版本',
    saveFailed: '工具规则未能保存。',
    footerDirty: (off, backOn) => `关闭 ${off} 个，重新开启 ${backOn === 0 ? '0' : backOn} 个`,
    discard: '放弃',
    save: '保存更改',
    saving: '正在保存…'
  },
  vocabulary: {
    facetRead: {
      label: '读取',
      long: '从此应用读取数据，不会做任何修改。'
    },
    facetWrite: {
      label: '写入',
      long: '在此应用中创建或修改内容。'
    },
    facetDestructive: {
      label: '破坏性',
      long: '可能会永久删除此应用中的内容。'
    },
    facetUnclassified: {
      label: '影响未知',
      long: '该应用未声明此工具的具体影响。'
    },
    hintReadOnly: {
      label: '只读',
      long: '此工具声明仅执行读取操作。'
    },
    hintCreate: {
      label: '创建',
      long: '新建数据或资源。'
    },
    hintUpdate: {
      label: '更新',
      long: '修改已存在的数据或资源。'
    },
    hintDelete: {
      label: '删除',
      long: '移除数据或资源。'
    },
    hintDestructive: {
      label: '破坏性',
      long: '所做的更改无法在此处撤销。'
    },
    hintIdempotent: {
      label: '可重复执行',
      long: '重复执行两次与执行一次效果相同。'
    },
    hintOpenWorld: {
      label: '外部访问',
      long: '会访问此应用之外的外部资源。'
    }
  }
}
