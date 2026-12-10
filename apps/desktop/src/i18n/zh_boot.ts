import type { Translations } from './types'

// 启动屏幕与更新等待页文案，由 zh.ts 组合引用。
export const zhBoot = {
  boot: {
    ready: 'Hermes 桌面端已就绪',
    loadingDesktopHeadline: '正在加载桌面应用…',
    loadingSubtitle: '待 Agent 准备就绪后会自动打开，请稍候片刻。',
    desktopBootFailedWithMessage: message => `桌面端启动失败：${message}`,
    steps: {
      connectingGateway: '正在连接桌面端网关',
      loadingSettings: '正在加载 Hermes 设置',
      loadingSessions: '正在加载最近会话',
      retryingRemoteBackend: '正在重连远程 Hermes 后端…',
      startingDesktopConnection: '正在建立桌面端连接',
      startingHermesDesktop: '正在启动 Hermes 桌面端…'
    },
    webapp: {
      ready: 'Hermes 已就绪',
      loadingHeadline: '正在加载网页应用…',
      steps: {
        startingConnection: '正在建立连接',
        startingHermes: '正在启动 Hermes…'
      }
    },
    errors: {
      backgroundExited: '驱动对话的后台服务意外关闭。请重启服务以继续使用——你的对话和设置均安然无恙。',
      backgroundExitedDuringStartup: 'Hermes 在启动后随即停止。',
      backendStopped: 'Hermes 后台服务已停止运行',
      restartHermes: '重启 Hermes',
      openLogs: '打开日志',
      desktopBootFailed: 'Hermes 无法启动',
      gatewayConnectionLost: 'Hermes 已断开连接',
      gatewayConnectionLostDetail:
        '仍在尝试自动重连。你可以继续阅读与撰写草稿；若持续异常，请立即重连或检查连接设置。',
      reconnectNow: '立即重连',
      connectionSettings: '连接设置',
      gatewaySignInRequired: '远程 Hermes 登录态已失效',
      gatewaySignInRequiredDetail: '请重新登录以恢复连接，你的对话与设置均完好保留。',
      signInAgain: '重新登录',
      ipcBridgeUnavailable: 'Hermes 桌面端无法与本地后台通信，请重启应用。'
    },
    causes: {
      exitedEarly: 'Hermes 后台服务在启动后立即退出。',
      timedOut: 'Hermes 后台服务未能在规定时间内响应。',
      permission: 'Hermes 无法写入数据目录（权限不足）。',
      diskFull: '磁盘空间已满，Hermes 无法启动。',
      portInUse: 'Hermes 所需的网络端口已被其他程序占用。',
      installMissing: 'Hermes 安装文件不完整，请选择“修复安装”以恢复。'
    },
    failure: {
      title: 'Hermes 无法启动',
      description: 'Hermes 后台服务未能启动。请尝试下方的恢复选项，这里的任何操作都不会删除你的对话或设置。',
      details: '详细信息',
      remoteTitle: '需要登录远程网关',
      remoteDescription: '远程网关会话已过期，请重新登录以恢复连接。你的对话与设置均不受影响。',
      webappTitle: '登录 Hermes',
      webappDescription: '请在此电脑上运行 hermes webapp 以登录当前浏览器。',
      retry: '重试',
      repairInstall: '修复安装',
      useLocalGateway: '使用本地网关',
      gatewaySettings: '网关设置',
      back: '返回',
      openLogs: '打开日志',
      repairHint: '修复操作会重新运行安装程序，在新机器上可能需要几分钟。',
      bundledReinstallHint: '当前打包版本无法在应用内自我修复，请重新安装应用以恢复后台组件。',
      reinstallApp: '重新安装应用',
      remoteSignInHint: signInLabel =>
        `将先退出已保存的远程浏览器会话，然后打开 ${signInLabel}。若要切回内置后端，请选择“使用本地网关”。`,
      signOutAndSignIn: '退出并重新登录',
      remoteFailureHint: '请在网关设置中检查网关地址与登录状态，或切换为本地网关。',
      cloudDownTitle: 'Nous Cloud Agent 暂时不可用',
      cloudDownDescription:
        '当前网关连接的 Nous 托管云端 Agent 返回了服务器错误，无法从此处重启——请检查其状态、切回本地网关或寻求支持。',
      cloudDownHint: '下方按钮可打开 Nous Portal 查看实例状态与控制项，或前往 Discord 获取帮助。',
      cloudDownCheckPortal: '查看 Portal 状态',
      cloudDownDiscord: '前往 Discord 获取帮助',
      hideRecentLogs: '隐藏最近日志',
      showRecentLogs: '查看最近日志',
      signedInTitle: '已登录',
      signedInMessage: '正在重新连接远程网关…',
      signInIncompleteTitle: '登录未完成',
      signInIncompleteMessage: '登录窗口在认证完成前已关闭。',
      browserSignInIncompleteMessage: '浏览器中的登录尚未完成。',
      signInFailed: '登录失败',
      signInToRemoteGateway: '登录远程网关',
      signInWithProvider: provider => `使用 ${provider} 登录`,
      identityProvider: '您的身份提供方'
    },
    updateHold: {
      title: '先前的更新仍在占用 Hermes',
      titleUnverified: 'Hermes 无法确认上次更新是否已完成',
      description: 'Hermes 正在暂缓启动，以免加载尚未替换完毕的文件。待更新占用解除后将自动启动。',
      heldByProcess: pid => `更新程序（进程 ${pid}）已退出，但其启动的子进程仍在占用 Hermes 安装目录。`,
      heldUnknown: '更新程序已退出，但其启动的子进程仍在占用 Hermes 安装目录。',
      unverified: '更新助手暂时无法核实占用 Hermes 安装目录的进程，系统正在持续检测。',
      since: time => `已自 ${time} 起等待`,
      lastChecked: time => `上次检查：${time}`,
      recoveryHint:
        '通常会在几分钟内自动解除。若长时间未恢复，请退出 Hermes，结束残留的 git 或 hermes 进程（或重启电脑）后再重新打开。',
      checkAgain: '重新检查',
      quit: '退出 Hermes',
      openLogs: '打开日志',
      startAnyway: '仍要启动…',
      confirmTitle: '确定在更新占用期间强制启动 Hermes？',
      confirmBody:
        '残留的更新进程可能仍在修改 Hermes 文件。此时启动可能会加载不完整的版本，需重新执行更新才能恢复正常。Hermes 会将此选择记入日志并保留更新标记。',
      confirmKeepWaiting: '继续等待',
      confirmStart: '仍要启动',
      startAnywayRefused: '在启动前安装目录的占用状态发生了变化，请重新查看后再试。'
    }
  }
} satisfies Pick<Translations, 'boot'>
