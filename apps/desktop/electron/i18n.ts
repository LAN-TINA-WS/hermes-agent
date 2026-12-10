/**
 * Main-process native UI localization for Electron menus, dialogs, boot
 * progress, OAuth loopback HTML, and self-update/uninstall messages.
 *
 * Pure and Electron-free so every helper can be unit-tested without booting
 * Electron. Defaults to `'en'` until `setElectronLocale()` is called by
 * `main.ts` (from `userData/locale.json`, `app.getLocale()`, or `hermes:locale`
 * IPC from the renderer).
 */

export type ElectronLocale = 'en' | 'zh' | 'zh-hant' | 'ja' | 'ar'

export const SUPPORTED_ELECTRON_LOCALES: readonly ElectronLocale[] = ['en', 'zh', 'zh-hant', 'ja', 'ar']

const EN_MESSAGES = {
  // Application menu
  'menu.about': 'About {appName}',
  'menu.checkForUpdates': 'Check for Updates…',
  'menu.services': 'Services',
  'menu.hide': 'Hide {appName}',
  'menu.hideOthers': 'Hide Others',
  'menu.showAll': 'Show All',
  'menu.quit': 'Quit {appName}',
  'menu.file': 'File',
  'menu.newWindow': 'New Window',
  'menu.openFolder': 'Open Folder…',
  'menu.close': 'Close',
  'menu.edit': 'Edit',
  'menu.undo': 'Undo',
  'menu.redo': 'Redo',
  'menu.cut': 'Cut',
  'menu.copy': 'Copy',
  'menu.paste': 'Paste',
  'menu.pasteAndMatchStyle': 'Paste and Match Style',
  'menu.delete': 'Delete',
  'menu.selectAll': 'Select All',
  'menu.view': 'View',
  'menu.reload': 'Reload',
  'menu.forceReload': 'Force Reload',
  'menu.toggleDevTools': 'Toggle Developer Tools',
  'menu.actualSize': 'Actual Size',
  'menu.zoomIn': 'Zoom In',
  'menu.zoomOut': 'Zoom Out',
  'menu.toggleFullScreen': 'Toggle Full Screen',
  'menu.window': 'Window',
  'menu.minimize': 'Minimize',
  'menu.zoom': 'Zoom',
  'menu.front': 'Bring All to Front',
  'menu.help': 'Help',

  // Context menu
  'context.openImage': 'Open Image',
  'context.copyImage': 'Copy Image',
  'context.copyImageAddress': 'Copy Image Address',
  'context.saveImageAs': 'Save Image As...',
  'context.openLink': 'Open Link',
  'context.copyLink': 'Copy Link',
  'context.addToDictionary': 'Add to dictionary',

  // Native dialogs & Quit Guard
  'dialog.saveImage': 'Save Image',
  'dialog.addContext': 'Add context',
  'dialog.save': 'Save',
  'dialog.chooseDefaultProjectDir': 'Choose default project directory',
  'quitGuard.keepRunning': 'Keep Running',
  'quitGuard.quitAnyway': 'Quit Anyway',
  'quitGuard.workingOne': 'Hermes is still working on 1 chat.',
  'quitGuard.workingMany': 'Hermes is still working on {count} chats.',
  'quitGuard.moreOne': '• 1 more',
  'quitGuard.moreMany': '• {count} more',
  'quitGuard.detail': 'Quitting stops the agent mid-turn. Any work it has not finished writing is lost.',

  // Boot progress
  'boot.waitingToStart': 'Waiting to start Hermes backend',
  'boot.waitingSetupChoice': 'Waiting for first-run setup choice',
  'boot.stillWaitingSetupChoice': 'Still waiting for first-run setup choice after {seconds} seconds',
  'boot.updateFinishing': 'An update is finishing — Hermes will start automatically when it completes…',
  'boot.usingBackend': 'Using {label}',
  'boot.runtimeReady': 'Hermes runtime is ready',
  'boot.restartingConnection': 'Restarting desktop connection',
  'boot.resolvingBackend': 'Resolving Hermes backend',
  'boot.connectingRemote': 'Connecting to remote Hermes backend at {url}',
  'boot.remoteReady': 'Remote Hermes backend is ready',
  'boot.resolvingRuntime': 'Resolving Hermes runtime',
  'boot.startingBackend': 'Starting Hermes backend via {label}',
  'boot.failedToStart': 'Hermes backend failed to start: {error}',
  'boot.exitedEarly': 'Hermes backend exited before it became ready ({reason}).',
  'boot.waitingLaunch': 'Waiting for Hermes backend to launch',
  'boot.waitingReady': 'Waiting for Hermes backend to become ready',
  'boot.finalizingStartup': 'Hermes backend is ready. Finalizing desktop startup',
  'boot.desktopBootFailed': 'Desktop boot failed: {error}',

  // OAuth / Cloud auth windows & loopback page
  'oauth.connectingCloudAgent': 'Connecting to Hermes Cloud agent…',
  'oauth.signInGateway': 'Sign in to Hermes gateway',
  'oauth.loginWindowClosed': 'Login window closed before authentication completed.',
  'oauth.signInCloud': 'Sign in to Hermes Cloud',
  'oauth.signInWindowClosed': 'Sign-in window closed before authentication completed.',
  'oauth.doneTitle': 'Signed in',
  'oauth.doneHeading': 'Signed in to Hermes',
  'oauth.doneBody': 'You can close this window and return to the app.',
  'oauth.timedOut':
    'Native sign-in timed out. The browser window may not have completed sign-in; open Settings → Gateway and try again.',
  'oauth.openBrowserFailed': 'Could not open the system browser for native sign-in: {error}',

  // Self-update, update-marker, venv-blocker, uninstall
  'update.notGitCheckout': "{root} isn't a git checkout — desktop self-update only runs against a source install.",
  'update.alreadyInProgress': 'An update is already in progress.',
  'update.alreadyRunningMarker':
    'An update is already running (PID {pid}, started {elapsed} ago). Wait for it to finish, then try again.',
  'update.handoffClosing':
    'Updating Hermes — this window will close and the updater will open. Don’t reopen Hermes yourself; it restarts automatically when the update finishes.',
  'update.abortedLocked':
    'Update aborted: another process is holding the Hermes install open (a second Hermes window or a terminal running hermes?). Close it and retry.',
  'update.updatingDeps': 'Updating Hermes (git + dependencies)…',
  'update.failed': 'hermes update failed.',
  'update.rebuildingDesktop': 'Rebuilding the desktop app…',
  'update.retryingRebuild': 'Retrying the desktop rebuild…',
  'update.rebuildFailed': 'Backend updated, but the desktop rebuild failed. Restart Hermes to retry.',
  'update.restarting': 'Restarting Hermes…',
  'update.manualRestart': 'Backend updated. Quit and reopen Hermes to load the new version.',
  'update.guiSkew':
    'Backend updated, but the desktop app package was not changed. Update or reinstall the Hermes desktop app to match.',
  'update.sandboxBlocked':
    'Backend updated. The rebuilt app can’t relaunch automatically (sandbox helper needs root). Quit and reopen Hermes to finish.',
  'update.restartToLoad': 'Backend updated. Restart Hermes to load the new version.',
  'update.installingAndRestarting': 'Installing the updated app and restarting…',
  'update.bothUpdatedRestart': 'Backend + app updated. Restart Hermes to load the new version.',
  'update.blockerHeader': 'Update aborted: another Hermes process is using this installation.',
  'update.blockerPrompt': 'These processes must be stopped before updating:',
  'update.blockerMore': '  ... and {count} more',
  'update.blockerHint':
    'Close the terminal, app, or service owning that process.  If it is a remote backend, stopping it will disconnect remote clients.',
  'update.blockerRetry': 'Then retry the update.',
  'update.probeFailed':
    'Update aborted: Desktop could not verify the Hermes installation is free.\n\nClose other Hermes windows and terminals, then retry.  If the problem\npersists, run `hermes update` in a terminal for detailed diagnostics.',
  'uninstall.alreadyInProgress': 'An uninstall is already in progress.',
  'uninstall.agentMissing': "Can't run the uninstaller: no Hermes agent venv at {venvRoot}.",
  'uninstall.backendTeardownFailed': 'Uninstall aborted: failed to stop Hermes backend ({error}).',
  'uninstall.backendLocked':
    'Uninstall aborted: another process is holding the Hermes install open (a second Hermes window or a terminal running hermes?). Close it and retry.'
} as const

export type ElectronI18nKey = keyof typeof EN_MESSAGES

type MessageCatalog = Record<ElectronI18nKey, string>

const ZH_MESSAGES: MessageCatalog = {
  'menu.about': '关于 {appName}',
  'menu.checkForUpdates': '检查更新…',
  'menu.services': '服务',
  'menu.hide': '隐藏 {appName}',
  'menu.hideOthers': '隐藏其他',
  'menu.showAll': '全部显示',
  'menu.quit': '退出 {appName}',
  'menu.file': '文件',
  'menu.newWindow': '新建窗口',
  'menu.openFolder': '打开文件夹…',
  'menu.close': '关闭',
  'menu.edit': '编辑',
  'menu.undo': '撤销',
  'menu.redo': '重做',
  'menu.cut': '剪切',
  'menu.copy': '复制',
  'menu.paste': '粘贴',
  'menu.pasteAndMatchStyle': '粘贴并匹配样式',
  'menu.delete': '删除',
  'menu.selectAll': '全选',
  'menu.view': '视图',
  'menu.reload': '重新加载',
  'menu.forceReload': '强制重新加载',
  'menu.toggleDevTools': '切换开发者工具',
  'menu.actualSize': '实际大小',
  'menu.zoomIn': '放大',
  'menu.zoomOut': '缩小',
  'menu.toggleFullScreen': '切换全屏',
  'menu.window': '窗口',
  'menu.minimize': '最小化',
  'menu.zoom': '缩放',
  'menu.front': '全部置于顶层',
  'menu.help': '帮助',

  'context.openImage': '打开图片',
  'context.copyImage': '复制图片',
  'context.copyImageAddress': '复制图片地址',
  'context.saveImageAs': '图片另存为…',
  'context.openLink': '打开链接',
  'context.copyLink': '复制链接',
  'context.addToDictionary': '添加到词典',

  'dialog.saveImage': '保存图片',
  'dialog.addContext': '添加上下文',
  'dialog.save': '保存',
  'dialog.chooseDefaultProjectDir': '选择默认项目目录',
  'quitGuard.keepRunning': '继续运行',
  'quitGuard.quitAnyway': '仍然退出',
  'quitGuard.workingOne': 'Hermes 正在处理 1 个对话。',
  'quitGuard.workingMany': 'Hermes 正在处理 {count} 个对话。',
  'quitGuard.moreOne': '• 另外 1 个',
  'quitGuard.moreMany': '• 另外 {count} 个',
  'quitGuard.detail': '退出将在当前轮次中途停止代理，尚未完成写入的工作将会丢失。',

  'boot.waitingToStart': '等待启动 Hermes 后端',
  'boot.waitingSetupChoice': '等待首次安装设置选择',
  'boot.stillWaitingSetupChoice': '仍在等待首次安装设置选择（已等待 {seconds} 秒）',
  'boot.updateFinishing': '更新即将完成，完成后将自动启动 Hermes…',
  'boot.usingBackend': '正在使用 {label}',
  'boot.runtimeReady': 'Hermes 运行时已就绪',
  'boot.restartingConnection': '正在重新连接桌面端',
  'boot.resolvingBackend': '正在解析 Hermes 后端',
  'boot.connectingRemote': '正在连接远程 Hermes 后端：{url}',
  'boot.remoteReady': '远程 Hermes 后端已就绪',
  'boot.resolvingRuntime': '正在解析 Hermes 运行时',
  'boot.startingBackend': '正在通过 {label} 启动 Hermes 后端',
  'boot.failedToStart': 'Hermes 后端启动失败：{error}',
  'boot.exitedEarly': 'Hermes 后端在就绪前意外退出（{reason}）。',
  'boot.waitingLaunch': '等待 Hermes 后端启动',
  'boot.waitingReady': '等待 Hermes 后端就绪',
  'boot.finalizingStartup': 'Hermes 后端已就绪，正在完成桌面启动',
  'boot.desktopBootFailed': '桌面端启动失败：{error}',

  'oauth.connectingCloudAgent': '正在连接 Hermes Cloud 代理…',
  'oauth.signInGateway': '登录 Hermes 网关',
  'oauth.loginWindowClosed': '认证完成前登录窗口已关闭。',
  'oauth.signInCloud': '登录 Hermes Cloud',
  'oauth.signInWindowClosed': '认证完成前登录窗口已关闭。',
  'oauth.doneTitle': '登录成功',
  'oauth.doneHeading': '已登录 Hermes',
  'oauth.doneBody': '你可以关闭此窗口并返回应用。',
  'oauth.timedOut': '本地登录超时。浏览器窗口可能尚未完成登录，请打开“设置 -> 网关”重试。',
  'oauth.openBrowserFailed': '无法打开系统浏览器进行登录：{error}',

  'update.notGitCheckout': '{root} 不是 Git 仓库检出目录，桌面端自更新仅支持源码安装。',
  'update.alreadyInProgress': '更新已在进行中。',
  'update.alreadyRunningMarker': '已有更新任务正在运行（PID {pid}，已运行 {elapsed}）。请等待其完成后再试。',
  'update.handoffClosing':
    '正在更新 Hermes，此窗口即将关闭并打开更新程序。请勿手动重新打开 Hermes，更新完成后会自动重启。',
  'update.abortedLocked':
    '更新已中止：其他进程正在占用 Hermes 安装目录（可能是另一个 Hermes 窗口或正在运行 hermes 的终端）。请关闭后重试。',
  'update.updatingDeps': '正在更新 Hermes（Git 与依赖）…',
  'update.failed': 'hermes update 执行失败。',
  'update.rebuildingDesktop': '正在重新构建桌面应用…',
  'update.retryingRebuild': '正在重试桌面应用构建…',
  'update.rebuildFailed': '后端已更新，但桌面应用重新构建失败。请重启 Hermes 后重试。',
  'update.restarting': '正在重启 Hermes…',
  'update.manualRestart': '后端已更新。请退出并重新打开 Hermes 以加载新版本。',
  'update.guiSkew': '后端已更新，但桌面应用安装包未变化。请更新或重新安装匹配的 Hermes 桌面应用。',
  'update.sandboxBlocked': '后端已更新，但重建后的应用无法自动重启（沙箱辅助程序需要 root 权限）。请退出并重新打开 Hermes 完成更新。',
  'update.restartToLoad': '后端已更新。请重启 Hermes 以加载新版本。',
  'update.installingAndRestarting': '正在安装更新后的应用并重启…',
  'update.bothUpdatedRestart': '后端与桌面应用均已更新。请重启 Hermes 以加载新版本。',
  'update.blockerHeader': '更新已中止：检测到其他 Hermes 进程正在使用此安装目录。',
  'update.blockerPrompt': '更新前必须停止以下进程：',
  'update.blockerMore': '  ... 以及另外 {count} 个进程',
  'update.blockerHint': '请关闭持有该进程的终端、应用或服务。如果是远程后端，停止它将断开远程客户端连接。',
  'update.blockerRetry': '然后重新尝试更新。',
  'update.probeFailed':
    '更新已中止：桌面端无法确认 Hermes 安装目录是否已空闲。\n\n请关闭其他 Hermes 窗口和终端后重试。如果问题持续，\n请在终端运行 `hermes update` 查看详细诊断信息。',
  'uninstall.alreadyInProgress': '卸载已在进行中。',
  'uninstall.agentMissing': '无法运行卸载程序：在 {venvRoot} 未找到 Hermes 代理虚拟环境。',
  'uninstall.backendTeardownFailed': '卸载已中止：无法停止 Hermes 后端（{error}）。',
  'uninstall.backendLocked':
    '卸载已中止：其他进程正在占用 Hermes 安装目录（可能是另一个 Hermes 窗口或正在运行 hermes 的终端）。请关闭后重试。'
}

const ZH_HANT_MESSAGES: MessageCatalog = {
  'menu.about': '關於 {appName}',
  'menu.checkForUpdates': '檢查更新…',
  'menu.services': '服務',
  'menu.hide': '隱藏 {appName}',
  'menu.hideOthers': '隱藏其他',
  'menu.showAll': '全部顯示',
  'menu.quit': '結束 {appName}',
  'menu.file': '檔案',
  'menu.newWindow': '新增視窗',
  'menu.openFolder': '開啟資料夾…',
  'menu.close': '關閉',
  'menu.edit': '編輯',
  'menu.undo': '復原',
  'menu.redo': '重做',
  'menu.cut': '剪下',
  'menu.copy': '複製',
  'menu.paste': '貼上',
  'menu.pasteAndMatchStyle': '貼上並符合樣式',
  'menu.delete': '刪除',
  'menu.selectAll': '全選',
  'menu.view': '檢視',
  'menu.reload': '重新載入',
  'menu.forceReload': '強制重新載入',
  'menu.toggleDevTools': '切換開發人員工具',
  'menu.actualSize': '實際大小',
  'menu.zoomIn': '放大',
  'menu.zoomOut': '縮小',
  'menu.toggleFullScreen': '切換全螢幕',
  'menu.window': '視窗',
  'menu.minimize': '最小化',
  'menu.zoom': '縮放',
  'menu.front': '全部移至最前',
  'menu.help': '說明',

  'context.openImage': '開啟圖片',
  'context.copyImage': '複製圖片',
  'context.copyImageAddress': '複製圖片位址',
  'context.saveImageAs': '另存圖片…',
  'context.openLink': '開啟連結',
  'context.copyLink': '複製連結',
  'context.addToDictionary': '加入詞典',

  'dialog.saveImage': '儲存圖片',
  'dialog.addContext': '新增上下文',
  'dialog.save': '儲存',
  'dialog.chooseDefaultProjectDir': '選擇預設專案目錄',
  'quitGuard.keepRunning': '繼續執行',
  'quitGuard.quitAnyway': '仍然結束',
  'quitGuard.workingOne': 'Hermes 正在處理 1 個對話。',
  'quitGuard.workingMany': 'Hermes 正在處理 {count} 個對話。',
  'quitGuard.moreOne': '• 另外 1 個',
  'quitGuard.moreMany': '• 另外 {count} 個',
  'quitGuard.detail': '結束會在目前輪次中途停止代理，尚未完成寫入的工作將會遺失。',

  'boot.waitingToStart': '等待啟動 Hermes 後端',
  'boot.waitingSetupChoice': '等待首次安裝設定選擇',
  'boot.stillWaitingSetupChoice': '仍在等待首次安裝設定選擇（已等待 {seconds} 秒）',
  'boot.updateFinishing': '更新即將完成，完成後會自動啟動 Hermes…',
  'boot.usingBackend': '正在使用 {label}',
  'boot.runtimeReady': 'Hermes 執行階段已就緒',
  'boot.restartingConnection': '正在重新連線桌面端',
  'boot.resolvingBackend': '正在解析 Hermes 後端',
  'boot.connectingRemote': '正在連線遠端 Hermes 後端：{url}',
  'boot.remoteReady': '遠端 Hermes 後端已就緒',
  'boot.resolvingRuntime': '正在解析 Hermes 執行階段',
  'boot.startingBackend': '正在透過 {label} 啟動 Hermes 後端',
  'boot.failedToStart': 'Hermes 後端啟動失敗：{error}',
  'boot.exitedEarly': 'Hermes 後端在就緒前意外結束（{reason}）。',
  'boot.waitingLaunch': '等待 Hermes 後端啟動',
  'boot.waitingReady': '等待 Hermes 後端就緒',
  'boot.finalizingStartup': 'Hermes 後端已就緒，正在完成桌面啟動',
  'boot.desktopBootFailed': '桌面端啟動失敗：{error}',

  'oauth.connectingCloudAgent': '正在連線 Hermes Cloud 代理…',
  'oauth.signInGateway': '登入 Hermes 閘道',
  'oauth.loginWindowClosed': '驗證完成前登入視窗已關閉。',
  'oauth.signInCloud': '登入 Hermes Cloud',
  'oauth.signInWindowClosed': '驗證完成前登入視窗已關閉。',
  'oauth.doneTitle': '登入成功',
  'oauth.doneHeading': '已登入 Hermes',
  'oauth.doneBody': '你可以關閉此視窗並返回應用程式。',
  'oauth.timedOut': '原生登入逾時。瀏覽器視窗可能尚未完成登入，請開啟「設定 -> 閘道」重試。',
  'oauth.openBrowserFailed': '無法開啟系統瀏覽器進行登入：{error}',

  'update.notGitCheckout': '{root} 不是 Git 儲存庫檢出目錄，桌面端自更新僅支援原始碼安裝。',
  'update.alreadyInProgress': '更新已在進行中。',
  'update.alreadyRunningMarker': '已有更新工作正在執行（PID {pid}，已執行 {elapsed}）。請等待完成後再試。',
  'update.handoffClosing':
    '正在更新 Hermes，此視窗即將關閉並開啟更新程式。請勿手動重新開啟 Hermes，更新完成後會自動重新啟動。',
  'update.abortedLocked':
    '更新已中止：其他程序正在佔用 Hermes 安裝目錄（可能是另一個 Hermes 視窗或正在執行 hermes 的終端機）。請關閉後重試。',
  'update.updatingDeps': '正在更新 Hermes（Git 與相依套件）…',
  'update.failed': 'hermes update 執行失敗。',
  'update.rebuildingDesktop': '正在重新建置桌面應用程式…',
  'update.retryingRebuild': '正在重試桌面應用程式建置…',
  'update.rebuildFailed': '後端已更新，但桌面應用程式重新建置失敗。請重新啟動 Hermes 後重試。',
  'update.restarting': '正在重新啟動 Hermes…',
  'update.manualRestart': '後端已更新。請結束並重新開啟 Hermes 以載入新版本。',
  'update.guiSkew': '後端已更新，但桌面應用程式套件未變更。請更新或重新安裝相符的 Hermes 桌面應用程式。',
  'update.sandboxBlocked': '後端已更新，但重建後的應用程式無法自動重啟（沙箱輔助程式需要 root 權限）。請結束並重新開啟 Hermes 完成更新。',
  'update.restartToLoad': '後端已更新。請重新啟動 Hermes 以載入新版本。',
  'update.installingAndRestarting': '正在安裝更新後的應用程式並重新啟動…',
  'update.bothUpdatedRestart': '後端與桌面應用程式均已更新。請重新啟動 Hermes 以載入新版本。',
  'update.blockerHeader': '更新已中止：偵測到其他 Hermes 程序正在使用此安裝目錄。',
  'update.blockerPrompt': '更新前必須停止以下程序：',
  'update.blockerMore': '  ... 以及另外 {count} 個程序',
  'update.blockerHint': '請關閉持有該程序的終端機、應用程式或服務。若為遠端後端，停止它會中斷遠端用戶端連線。',
  'update.blockerRetry': '然後重新嘗試更新。',
  'update.probeFailed':
    '更新已中止：桌面端無法確認 Hermes 安裝目錄是否已空閒。\n\n請關閉其他 Hermes 視窗與終端機後重試。若問題持續，\n請在終端機執行 `hermes update` 查看詳細診斷資訊。',
  'uninstall.alreadyInProgress': '解除安裝已在進行中。',
  'uninstall.agentMissing': '無法執行解除安裝程式：在 {venvRoot} 找不到 Hermes 代理虛擬環境。',
  'uninstall.backendTeardownFailed': '解除安裝已中止：無法停止 Hermes 後端（{error}）。',
  'uninstall.backendLocked':
    '解除安裝已中止：其他程序正在佔用 Hermes 安裝目錄（可能是另一個 Hermes 視窗或正在執行 hermes 的終端機）。請關閉後重試。'
}

const JA_MESSAGES: MessageCatalog = {
  'menu.about': '{appName} について',
  'menu.checkForUpdates': 'アップデートを確認…',
  'menu.services': 'サービス',
  'menu.hide': '{appName} を隠す',
  'menu.hideOthers': 'ほかを隠す',
  'menu.showAll': 'すべてを表示',
  'menu.quit': '{appName} を終了',
  'menu.file': 'ファイル',
  'menu.newWindow': '新規ウィンドウ',
  'menu.openFolder': 'フォルダを開く…',
  'menu.close': '閉じる',
  'menu.edit': '編集',
  'menu.undo': '取り消す',
  'menu.redo': 'やり直す',
  'menu.cut': '切り取り',
  'menu.copy': 'コピー',
  'menu.paste': '貼り付け',
  'menu.pasteAndMatchStyle': 'スタイルを合わせて貼り付け',
  'menu.delete': '削除',
  'menu.selectAll': 'すべて選択',
  'menu.view': '表示',
  'menu.reload': '再読み込み',
  'menu.forceReload': '強制再読み込み',
  'menu.toggleDevTools': '開発者ツールを切り替え',
  'menu.actualSize': '実際のサイズ',
  'menu.zoomIn': '拡大',
  'menu.zoomOut': '縮小',
  'menu.toggleFullScreen': 'フルスクリーンを切り替え',
  'menu.window': 'ウィンドウ',
  'menu.minimize': '最小化',
  'menu.zoom': '拡大／縮小',
  'menu.front': 'すべてを手前に移動',
  'menu.help': 'ヘルプ',

  'context.openImage': '画像を開く',
  'context.copyImage': '画像をコピー',
  'context.copyImageAddress': '画像のアドレスをコピー',
  'context.saveImageAs': '名前を付けて画像を保存…',
  'context.openLink': 'リンクを開く',
  'context.copyLink': 'リンクをコピー',
  'context.addToDictionary': '辞書に追加',

  'dialog.saveImage': '画像を保存',
  'dialog.addContext': 'コンテキストを追加',
  'dialog.save': '保存',
  'dialog.chooseDefaultProjectDir': 'デフォルトのプロジェクトフォルダを選択',
  'quitGuard.keepRunning': '実行を続ける',
  'quitGuard.quitAnyway': 'そのまま終了',
  'quitGuard.workingOne': 'Hermes は 1 件のチャットを処理中です。',
  'quitGuard.workingMany': 'Hermes は {count} 件のチャットを処理中です。',
  'quitGuard.moreOne': '• 他 1 件',
  'quitGuard.moreMany': '• 他 {count} 件',
  'quitGuard.detail': '終了するとエージェントの処理が途中で停止し、書きかけの作業は失われます。',

  'boot.waitingToStart': 'Hermes バックエンドの起動を待機中',
  'boot.waitingSetupChoice': '初回セットアップの選択を待機中',
  'boot.stillWaitingSetupChoice': '初回セットアップの選択を待機中（{seconds} 秒経過）',
  'boot.updateFinishing': 'アップデートを完了しています — 完了後に Hermes を自動起動します…',
  'boot.usingBackend': '{label} を使用中',
  'boot.runtimeReady': 'Hermes ランタイムの準備が整いました',
  'boot.restartingConnection': 'デスクトップ接続を再起動しています',
  'boot.resolvingBackend': 'Hermes バックエンドを解決しています',
  'boot.connectingRemote': 'リモート Hermes バックエンドに接続中: {url}',
  'boot.remoteReady': 'リモート Hermes バックエンドの準備が整いました',
  'boot.resolvingRuntime': 'Hermes ランタイムを解決しています',
  'boot.startingBackend': '{label} で Hermes バックエンドを起動中',
  'boot.failedToStart': 'Hermes バックエンドの起動に失敗しました: {error}',
  'boot.exitedEarly': 'Hermes バックエンドが準備完了前に終了しました（{reason}）。',
  'boot.waitingLaunch': 'Hermes バックエンドの起動を待っています',
  'boot.waitingReady': 'Hermes バックエンドの準備完了を待っています',
  'boot.finalizingStartup': 'Hermes バックエンドの準備が整いました。起動を完了しています',
  'boot.desktopBootFailed': 'デスクトップの起動に失敗しました: {error}',

  'oauth.connectingCloudAgent': 'Hermes Cloud エージェントに接続中…',
  'oauth.signInGateway': 'Hermes ゲートウェイにサインイン',
  'oauth.loginWindowClosed': '認証が完了する前にログインウィンドウが閉じられました。',
  'oauth.signInCloud': 'Hermes Cloud にサインイン',
  'oauth.signInWindowClosed': '認証が完了する前にサインインウィンドウが閉じられました。',
  'oauth.doneTitle': 'サインイン完了',
  'oauth.doneHeading': 'Hermes にサインインしました',
  'oauth.doneBody': 'このウィンドウを閉じてアプリに戻ることができます。',
  'oauth.timedOut':
    'ネイティブサインインがタイムアウトしました。ブラウザでサインインが完了していない可能性があります。「設定 -> ゲートウェイ」からもう一度お試しください。',
  'oauth.openBrowserFailed': 'サインイン用のシステムブラウザを開けませんでした: {error}',

  'update.notGitCheckout': '{root} は Git チェックアウトではありません。デスクトップ自動更新はソースインストールでのみ実行できます。',
  'update.alreadyInProgress': 'アップデートはすでに進行中です。',
  'update.alreadyRunningMarker':
    '別のアップデートが実行中です（PID {pid}、{elapsed} 前に開始）。完了を待ってからもう一度お試しください。',
  'update.handoffClosing':
    'Hermes を更新しています — このウィンドウは閉じてアップデータが起動します。完了後に自動で再起動するため、手動で再起動しないでください。',
  'update.abortedLocked':
    'アップデートを中止しました: 別のプロセスが Hermes のインストール先を使用中です（別の Hermes ウィンドウや hermes を実行中のターミナル）。閉じてから再試行してください。',
  'update.updatingDeps': 'Hermes を更新中（git + 依存関係）…',
  'update.failed': 'hermes update に失敗しました。',
  'update.rebuildingDesktop': 'デスクトップアプリを再ビルドしています…',
  'update.retryingRebuild': 'デスクトップアプリの再ビルドを再試行しています…',
  'update.rebuildFailed': 'バックエンドは更新されましたが、デスクトップの再ビルドに失敗しました。Hermes を再起動して再試行してください。',
  'update.restarting': 'Hermes を再起動しています…',
  'update.manualRestart': 'バックエンドが更新されました。新バージョンを読み込むには Hermes を終了して再度開いてください。',
  'update.guiSkew':
    'バックエンドは更新されましたが、デスクトップアプリのパッケージは変更されていません。対応する Hermes デスクトップアプリを更新または再インストールしてください。',
  'update.sandboxBlocked':
    'バックエンドは更新されましたが、再ビルドされたアプリを自動再起動できません（サンドボックスヘルパーに root 権限が必要です）。Hermes を終了して再度開いてください。',
  'update.restartToLoad': 'バックエンドが更新されました。Hermes を再起動して新バージョンを読み込んでください。',
  'update.installingAndRestarting': '更新されたアプリをインストールして再起動しています…',
  'update.bothUpdatedRestart': 'バックエンドとアプリが更新されました。Hermes を再起動して新バージョンを読み込んでください。',
  'update.blockerHeader': 'アップデートを中止しました: 別の Hermes プロセスがこのインストールを使用しています。',
  'update.blockerPrompt': '更新前に以下のプロセスを停止する必要があります:',
  'update.blockerMore': '  ... 他 {count} 件',
  'update.blockerHint':
    '該当プロセスを実行しているターミナル、アプリ、またはサービスを閉じてください。リモートバックエンドの場合、停止するとリモートクライアントが切断されます。',
  'update.blockerRetry': 'その後、アップデートを再試行してください。',
  'update.probeFailed':
    'アップデートを中止しました: Hermes インストールが使用中でないことを確認できませんでした。\n\n他の Hermes ウィンドウやターミナルを閉じてから再試行してください。問題が続く場合は、\nターミナルで `hermes update` を実行して詳細を確認してください。',
  'uninstall.alreadyInProgress': 'アンインストールはすでに進行中です。',
  'uninstall.agentMissing': 'アンインストーラを実行できません: {venvRoot} に Hermes エージェントの venv が見つかりません。',
  'uninstall.backendTeardownFailed': 'アンインストールを中止しました: Hermes バックエンドの停止に失敗しました（{error}）。',
  'uninstall.backendLocked':
    'アンインストールを中止しました: 別のプロセスが Hermes のインストール先を使用中です（別の Hermes ウィンドウや hermes を実行中のターミナル）。閉じてから再試行してください。'
}

const AR_MESSAGES: MessageCatalog = {
  'menu.about': 'حول {appName}',
  'menu.checkForUpdates': 'التحقق من التحديثات…',
  'menu.services': 'الخدمات',
  'menu.hide': 'إخفاء {appName}',
  'menu.hideOthers': 'إخفاء البقية',
  'menu.showAll': 'إظهار الكل',
  'menu.quit': 'إنهاء {appName}',
  'menu.file': 'ملف',
  'menu.newWindow': 'نافذة جديدة',
  'menu.openFolder': 'فتح مجلد…',
  'menu.close': 'إغلاق',
  'menu.edit': 'تحرير',
  'menu.undo': 'تراجع',
  'menu.redo': 'إعادة',
  'menu.cut': 'قص',
  'menu.copy': 'نسخ',
  'menu.paste': 'لصق',
  'menu.pasteAndMatchStyle': 'لصق ومطابقة النمط',
  'menu.delete': 'حذف',
  'menu.selectAll': 'تحديد الكل',
  'menu.view': 'عرض',
  'menu.reload': 'إعادة التحميل',
  'menu.forceReload': 'فرض إعادة التحميل',
  'menu.toggleDevTools': 'تبديل أدوات المطور',
  'menu.actualSize': 'الحجم الفعلي',
  'menu.zoomIn': 'تكبير',
  'menu.zoomOut': 'تصغير',
  'menu.toggleFullScreen': 'تبديل ملء الشاشة',
  'menu.window': 'نافذة',
  'menu.minimize': 'تصغير',
  'menu.zoom': 'تكبير/تصغير',
  'menu.front': 'إحضار الكل للمقدمة',
  'menu.help': 'مساعدة',

  'context.openImage': 'فتح الصورة',
  'context.copyImage': 'نسخ الصورة',
  'context.copyImageAddress': 'نسخ عنوان الصورة',
  'context.saveImageAs': 'حفظ الصورة باسم…',
  'context.openLink': 'فتح الرابط',
  'context.copyLink': 'نسخ الرابط',
  'context.addToDictionary': 'إضافة إلى القاموس',

  'dialog.saveImage': 'حفظ الصورة',
  'dialog.addContext': 'إضافة سياق',
  'dialog.save': 'حفظ',
  'dialog.chooseDefaultProjectDir': 'اختيار مجلد المشروع الافتراضي',
  'quitGuard.keepRunning': 'متابعة التشغيل',
  'quitGuard.quitAnyway': 'الإنهاء على أي حال',
  'quitGuard.workingOne': 'لا يزال Hermes يعمل على محادثة واحدة.',
  'quitGuard.workingMany': 'لا يزال Hermes يعمل على {count} محادثات.',
  'quitGuard.moreOne': '• 1 أخرى',
  'quitGuard.moreMany': '• {count} أخرى',
  'quitGuard.detail': 'سيؤدي الإنهاء إلى إيقاف الوكيل في منتصف الجولة، وسيفقد أي عمل لم يكتمل حفظه.',

  'boot.waitingToStart': 'بانتظار بدء تشغيل خادم Hermes الخلفي',
  'boot.waitingSetupChoice': 'بانتظار اختيار الإعداد الأولي',
  'boot.stillWaitingSetupChoice': 'لا يزال بانتظار اختيار الإعداد الأولي بعد {seconds} ثانية',
  'boot.updateFinishing': 'يجري إنهاء التحديث — سيبدأ Hermes تلقائياً عند الاكتمال…',
  'boot.usingBackend': 'يتم استخدام {label}',
  'boot.runtimeReady': 'بيئة تشغيل Hermes جاهزة',
  'boot.restartingConnection': 'جارٍ إعادة تشغيل اتصال سطح المكتب',
  'boot.resolvingBackend': 'جارٍ تحديد خادم Hermes الخلفي',
  'boot.connectingRemote': 'جارٍ الاتصال بخادم Hermes البعيد على {url}',
  'boot.remoteReady': 'خادم Hermes البعيد جاهز',
  'boot.resolvingRuntime': 'جارٍ تحديد بيئة تشغيل Hermes',
  'boot.startingBackend': 'جارٍ تشغيل خادم Hermes الخلفي عبر {label}',
  'boot.failedToStart': 'فشل بدء تشغيل خادم Hermes الخلفي: {error}',
  'boot.exitedEarly': 'توقف خادم Hermes الخلفي قبل أن يصبح جاهزاً ({reason}).',
  'boot.waitingLaunch': 'بانتظار إطلاق خادم Hermes الخلفي',
  'boot.waitingReady': 'بانتظار جاهزية خادم Hermes الخلفي',
  'boot.finalizingStartup': 'خادم Hermes الخلفي جاهز. جارٍ إنهاء بدء التشغيل',
  'boot.desktopBootFailed': 'فشل تشغيل تطبيق سطح المكتب: {error}',

  'oauth.connectingCloudAgent': 'جارٍ الاتصال بوكيل Hermes Cloud…',
  'oauth.signInGateway': 'تسجيل الدخول إلى بوابة Hermes',
  'oauth.loginWindowClosed': 'أُغلقت نافذة تسجيل الدخول قبل اكتمال المصادقة.',
  'oauth.signInCloud': 'تسجيل الدخول إلى Hermes Cloud',
  'oauth.signInWindowClosed': 'أُغلقت نافذة تسجيل الدخول قبل اكتمال المصادقة.',
  'oauth.doneTitle': 'تم تسجيل الدخول',
  'oauth.doneHeading': 'تم تسجيل الدخول إلى Hermes',
  'oauth.doneBody': 'يمكنك إغلاق هذه النافذة والعودة إلى التطبيق.',
  'oauth.timedOut':
    'انتهت مهلة تسجيل الدخول الأصلي. ربما لم يكتمل تسجيل الدخول في المتصفح؛ افتح الإعدادات -> البوابة وحاول مجدداً.',
  'oauth.openBrowserFailed': 'تعذر فتح متصفح النظام لتسجيل الدخول: {error}',

  'update.notGitCheckout': '{root} ليس مستودع Git — يعمل التحديث التلقائي فقط مع التثبيت من المصدر.',
  'update.alreadyInProgress': 'التحديث قيد التنفيذ بالفعل.',
  'update.alreadyRunningMarker': 'هناك تحديث قيد التشغيل بالفعل (PID {pid}، بدأ منذ {elapsed}). انتظر حتى ينتهي ثم أعد المحاولة.',
  'update.handoffClosing':
    'جارٍ تحديث Hermes — ستُغلق هذه النافذة ويُفتح برنامج التحديث. لا تعد فتح Hermes يدوياً؛ سيُعاد تشغيله تلقائياً عند انتهاء التحديث.',
  'update.abortedLocked':
    'أُلغي التحديث: هناك عملية أخرى تستخدم تثبيت Hermes (نافذة Hermes أخرى أو طرفية تشغل hermes). أغلقها وأعد المحاولة.',
  'update.updatingDeps': 'جارٍ تحديث Hermes (Git والتبعيات)…',
  'update.failed': 'فشل تنفيذ hermes update.',
  'update.rebuildingDesktop': 'جارٍ إعادة بناء تطبيق سطح المكتب…',
  'update.retryingRebuild': 'جارٍ إعادة محاولة بناء تطبيق سطح المكتب…',
  'update.rebuildFailed': 'تم تحديث الخادم الخلفي، لكن فشلت إعادة بناء تطبيق سطح المكتب. أعد تشغيل Hermes للمحاولة مجدداً.',
  'update.restarting': 'جارٍ إعادة تشغيل Hermes…',
  'update.manualRestart': 'تم تحديث الخادم الخلفي. أغلق Hermes وأعد فتحه لتحميل الإصدار الجديد.',
  'update.guiSkew': 'تم تحديث الخادم الخلفي، لكن حزمة تطبيق سطح المكتب لم تتغير. حدّث تطبيق Hermes أو أعد تثبيته ليتطابق.',
  'update.sandboxBlocked':
    'تم تحديث الخادم الخلفي، لكن تعذرت إعادة تشغيل التطبيق تلقائياً (أداة الحماية تحتاج صلاحيات root). أغلق Hermes وأعد فتحه للإتمام.',
  'update.restartToLoad': 'تم تحديث الخادم الخلفي. أعد تشغيل Hermes لتحميل الإصدار الجديد.',
  'update.installingAndRestarting': 'جارٍ تثبيت التطبيق المحدّث وإعادة التشغيل…',
  'update.bothUpdatedRestart': 'تم تحديث الخادم الخلفي والتطبيق. أعد تشغيل Hermes لتحميل الإصدار الجديد.',
  'update.blockerHeader': 'أُلغي التحديث: هناك عملية Hermes أخرى تستخدم هذا التثبيت.',
  'update.blockerPrompt': 'يجب إيقاف العمليات التالية قبل التحديث:',
  'update.blockerMore': '  ... و {count} أخرى',
  'update.blockerHint': 'أغلق الطرفية أو التطبيق أو الخدمة التي تملك هذه العملية. إذا كان خادماً بعيداً فسيؤدي إيقافه إلى فصل العملاء البعيدين.',
  'update.blockerRetry': 'ثم أعد محاولة التحديث.',
  'update.probeFailed':
    'أُلغي التحديث: لم يتمكن تطبيق سطح المكتب من التحقق من خلو تثبيت Hermes.\n\nأغلق نوافذ وطرفيات Hermes الأخرى ثم أعد المحاولة. إذا استمرت المشكلة،\nشغّل `hermes update` في الطرفية للحصول على تفاصيل التشخيص.',
  'uninstall.alreadyInProgress': 'إلغاء التثبيت قيد التنفيذ بالفعل.',
  'uninstall.agentMissing': 'تعذر تشغيل برنامج إلغاء التثبيت: لا توجد بيئة venv لوكيل Hermes في {venvRoot}.',
  'uninstall.backendTeardownFailed': 'أُلغي إلغاء التثبيت: فشل إيقاف خادم Hermes الخلفي ({error}).',
  'uninstall.backendLocked':
    'أُلغي إلغاء التثبيت: هناك عملية أخرى تستخدم تثبيت Hermes (نافذة Hermes أخرى أو طرفية تشغل hermes). أغلقها وأعد المحاولة.'
}

const CATALOGS: Record<ElectronLocale, MessageCatalog> = {
  en: EN_MESSAGES,
  zh: ZH_MESSAGES,
  'zh-hant': ZH_HANT_MESSAGES,
  ja: JA_MESSAGES,
  ar: AR_MESSAGES
}

const EXACT_LOCALE_ALIASES: Record<string, ElectronLocale> = {
  en: 'en',
  'en-us': 'en',
  en_us: 'en',
  zh: 'zh',
  'zh-cn': 'zh',
  zh_cn: 'zh',
  'zh-sg': 'zh',
  zh_sg: 'zh',
  'zh-hans': 'zh',
  zh_hans: 'zh',
  'zh-hans-cn': 'zh',
  zh_hans_cn: 'zh',
  'zh-tw': 'zh-hant',
  zh_tw: 'zh-hant',
  'zh-hk': 'zh-hant',
  zh_hk: 'zh-hant',
  'zh-mo': 'zh-hant',
  zh_mo: 'zh-hant',
  'zh-hant': 'zh-hant',
  zh_hant: 'zh-hant',
  'zh-hant-tw': 'zh-hant',
  zh_hant_tw: 'zh-hant',
  'zh-hant-hk': 'zh-hant',
  zh_hant_hk: 'zh-hant',
  ja: 'ja',
  'ja-jp': 'ja',
  ja_jp: 'ja',
  ar: 'ar',
  'ar-sa': 'ar',
  ar_sa: 'ar',
  'ar-ae': 'ar',
  ar_ae: 'ar',
  'ar-eg': 'ar',
  ar_eg: 'ar',
  arabic: 'ar',
  العربية: 'ar'
}

let currentLocale: ElectronLocale = 'en'

export function normalizeElectronLocale(raw: unknown): ElectronLocale {
  if (typeof raw !== 'string') {
    return 'en'
  }

  const trimmed = raw.trim().toLowerCase()

  if (!trimmed) {
    return 'en'
  }

  const exact = EXACT_LOCALE_ALIASES[trimmed]

  if (exact) {
    return exact
  }

  const normalized = trimmed.replace(/_/g, '-')

  if (normalized.startsWith('zh-hant') || normalized === 'zh-tw' || normalized === 'zh-hk' || normalized === 'zh-mo') {
    return 'zh-hant'
  }

  if (normalized.startsWith('zh')) {
    return 'zh'
  }

  if (normalized.startsWith('ja')) {
    return 'ja'
  }

  if (normalized.startsWith('ar')) {
    return 'ar'
  }

  return 'en'
}

export function getElectronLocale(): ElectronLocale {
  return currentLocale
}

export function setElectronLocale(raw: unknown): ElectronLocale {
  currentLocale = normalizeElectronLocale(raw)

  return currentLocale
}

export function htmlDirForLocale(locale: ElectronLocale = currentLocale): 'rtl' | 'ltr' {
  return locale === 'ar' ? 'rtl' : 'ltr'
}

export const ELECTRON_I18N_KEYS = Object.keys(EN_MESSAGES) as ElectronI18nKey[]

export function tElectron(
  key: ElectronI18nKey,
  vars?: Record<string, string | number>,
  locale: ElectronLocale = currentLocale
): string {
  const catalog = CATALOGS[locale] ?? EN_MESSAGES
  const template = catalog[key] ?? EN_MESSAGES[key]

  if (!vars) {
    return template
  }

  return template.replace(/\{(\w+)\}/g, (match, name) => {
    const val = vars[name]

    return val === undefined ? match : String(val)
  })
}
