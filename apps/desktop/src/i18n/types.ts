// Desktop i18n type contract.
//
// `Translations` is the single source of truth for every translatable string
// surface. Fully translated locale files may satisfy this interface directly;
// partial locales should use `defineLocale()` so missing desktop-only strings
// fall back to English while new keys remain type-checked.

export type Locale = 'en' | 'zh' | 'zh-hant' | 'ja' | 'ar'

export type ToolTitleKey =
  | 'browser_click'
  | 'browser_fill'
  | 'browser_navigate'
  | 'browser_snapshot'
  | 'browser_take_screenshot'
  | 'browser_type'
  | 'clarify'
  | 'cronjob'
  | 'edit_file'
  | 'execute_code'
  | 'image_generate'
  | 'list_files'
  | 'memory'
  | 'patch'
  | 'read_file'
  | 'search_files'
  | 'session_search_recall'
  | 'terminal'
  | 'todo'
  | 'vision_analyze'
  | 'web_extract'
  | 'web_search'
  | 'write_file'

interface ToolTitleCopy {
  done: string
  pending: string
  pendingAction: string
}

interface ModeOptionCopy {
  label: string
  description: string
}

interface AuxTaskCopy {
  label: string
  hint: string
}

export interface Translations {
  common: {
    apply: string
    back: string
    save: string
    saving: string
    cancel: string
    change: string
    choose: string
    clear: string
    close: string
    collapse: string
    confirm: string
    connect: string
    connecting: string
    continue: string
    copied: string
    copy: string
    copyFailed: string
    delete: string
    docs: string
    done: string
    error: string
    expand: string
    failed: string
    formatJson: string
    free: string
    loading: string
    notSet: string
    refresh: string
    remove: string
    replace: string
    retry: string
    run: string
    send: string
    set: string
    skip: string
    update: string
    tryHint: (term: string) => string
    on: string
    off: string
  }

  fileMenu: {
    revealFinder: string
    revealExplorer: string
    revealFileManager: string
    revealInSidebar: string
    copyPath: string
    copyRelativePath: string
    rename: string
    delete: string
    renameTitle: string
    renameLabel: string
    deleteTitle: (name: string) => string
    deleteBody: string
    pathCopied: string
  }

  boot: {
    ready: string
    desktopBootFailedWithMessage: (message: string) => string
    steps: {
      connectingGateway: string
      loadingSettings: string
      loadingSessions: string
      startingDesktopConnection: string
      startingHermesDesktop: string
    }
    errors: {
      backgroundExited: string
      backgroundExitedDuringStartup: string
      backendStopped: string
      desktopBootFailed: string
      gatewayConnectionLost: string
      gatewaySignInRequired: string
      ipcBridgeUnavailable: string
    }
    failure: {
      title: string
      description: string
      remoteTitle: string
      remoteDescription: string
      retry: string
      repairInstall: string
      useLocalGateway: string
      gatewaySettings: string
      back: string
      openLogs: string
      repairHint: string
      remoteSignInHint: (signInLabel: string) => string
      signOutAndSignIn: string
      remoteFailureHint: string
      hideRecentLogs: string
      showRecentLogs: string
      signedInTitle: string
      signedInMessage: string
      signInIncompleteTitle: string
      signInIncompleteMessage: string
      signInFailed: string
      signInToRemoteGateway: string
      signInWithProvider: (provider: string) => string
      identityProvider: string
    }
    phases: Record<string, string>
    gatewayUnavailable: string
  }

  notifications: {
    region: string
    hide: string
    show: string
    more: (count: number) => string
    clearAll: string
    dismiss: string
    details: string
    copyDetail: string
    copyDetailFailed: string
    backendOutOfDateTitle: string
    backendOutOfDateMessage: string
    installMethodUnsupportedTitle: string
    updateHermes: string
    updateReadyTitle: string
    updateReadyMessage: (count: number) => string
    seeWhatsNew: string
    errors: {
      elevenLabsNeedsKey: string
      elevenLabsRejectedKey: string
      diskFull: string
      gatewayAuthFailed: string
      methodNotAllowed: string
      microphonePermission: string
      openaiRejectedApiKey: string
      openaiRejectedApiKeyWithStatus: (status: string) => string
      openaiTtsNeedsKey: string
      rewindCompactedOrArchived: string
      rewindEmptyTranscriptRefused: string
      rewindTargetMissing: string
    }
    voice: {
      configureSpeechToText: string
      couldNotStartSession: string
      microphoneAccessDenied: string
      microphoneConstraintsUnsupported: string
      microphoneFailed: string
      microphoneInUse: string
      microphonePermissionDenied: string
      microphoneStartFailed: string
      microphoneUnsupported: string
      noMicrophone: string
      noSpeechDetected: string
      playbackFailed: string
      recordingFailed: string
      sayStopToEnd: (phrase: string) => string
      transcriptionFailed: string
      transcriptionUnavailable: string
      tryRecordingAgain: string
      unavailable: string
    }
    // Native OS notification copy (titles + generic fallback bodies). Dynamic
    // bodies (the agent's reply, a command, an error) are passed through raw.
    native: {
      approvalTitle: string
      approveAction: string
      rejectAction: string
      inputTitle: string
      inputBody: string
      turnDoneTitle: string
      turnDoneBody: string
      turnErrorTitle: string
      backgroundDoneTitle: string
      backgroundFailedTitle: string
      creditsTitle: string
    }
  }

  remoteDisplayBanner: {
    message: (reason: string) => string
  }

  billingBlock: {
    titleNous: string
    titleProvider: (provider: string) => string
    fallbackMessage: string
    openBilling: string
    addCredits: string
    dismiss: string
  }

  titlebar: {
    hideSidebar: string
    showSidebar: string
    search: string
    searchTitle: string
    swapSidebarSides: string
    hideRightSidebar: string
    showRightSidebar: string
    muteHaptics: string
    unmuteHaptics: string
    openSettings: string
    openStarmap: string
    openKeybinds: string
    layoutEditor: string
    layoutEditorTitle: string
  }

  keybinds: {
    title: string
    subtitle: (open: string) => string
    search: string
    rebind: string
    reset: string
    resetAll: string
    pressKey: string
    set: string
    conflictWith: (label: string) => string
    categories: Record<string, string>
    actions: Record<string, string>
  }

  // Find-in-page bar (⌘F). `close` reuses common.close.
  findInPage: {
    next: string
    previous: string
  }

  language: {
    label: string
    description: string
    saving: string
    saveError: string
    switchTo: string
    searchPlaceholder: string
    noResults: string
  }

  settings: {
    closeSettings: string
    exportConfig: string
    importConfig: string
    resetToDefaults: string
    resetConfirm: string
    exportFailed: string
    resetFailed: string
    nav: {
      providers: string
      providerAccounts: string
      providerApiKeys: string
      providerCustomEndpoints: string
      gateway: string
      apiKeys: string
      keybinds: string
      keysTools: string
      keysSettings: string
      mcp: string
      archivedChats: string
      about: string
      billing: string
      notifications: string
      plugins: string
    }
    navGroups: {
      general: string
      intelligence: string
      connections: string
      system: string
    }
    plugins: {
      title: string
      blurb: string
      count: (n: number) => string
      openFolder: string
      rescan: string
      reveal: string
      enable: string
      disable: string
      failed: string
      empty: string
      kinds: { bundled: string; disk: string; runtime: string }
    }
    notifications: {
      title: string
      intro: string
      enableAll: string
      enableAllDesc: string
      focusedHint: string
      kinds: Record<
        'approval' | 'backgroundDone' | 'credits' | 'input' | 'plugin' | 'turnDone' | 'turnError',
        { label: string; description: string }
      >
      test: string
      testTitle: string
      testBody: string
      testSent: string
      testUnsupported: string
      completionSoundTitle: string
      completionSoundDesc: string
      completionSoundPreview: string
    }
    sections: Record<string, string>
    searchPlaceholder: Record<'about' | 'config' | 'gateway' | 'keys' | 'mcp' | 'sessions', string>
    modeOptions: Record<'light' | 'dark' | 'system', ModeOptionCopy>
    appearance: {
      title: string
      intro: string
      colorMode: string
      colorModeDesc: string
      toolViewTitle: string
      toolViewDesc: string
      uiScaleTitle: string
      uiScaleDesc: (percent: number) => string
      terminalFontTitle: string
      terminalFontDesc: string
      terminalFontPlaceholder: string
      terminalFontPreview: string
      terminalFontReset: string
      translucencyTitle: string
      translucencyDesc: string
      backdropTitle: string
      backdropDesc: string
      reactionsTitle: string
      reactionsDesc: string
      embedsTitle: string
      embedsDesc: string
      embedsAsk: string
      embedsAlways: string
      embedsOff: string
      embedsReset: (count: number) => string
      product: string
      productDesc: string
      technical: string
      technicalDesc: string
      themeTitle: string
      themeDesc: string
      themeProfileNote: (profile: string) => string
      installTitle: string
      installDesc: string
      installPlaceholder: string
      installButton: string
      installing: string
      installError: string
      installed: (name: string) => string
      removeTheme: string
      importedBadge: string
      pet: {
        title: string
        intro: string
        restartHint: string
        on: string
        off: string
        scaleTitle: string
        scaleDesc: string
        roamTitle: string
        roamDesc: string
        chooseTitle: string
        chooseDesc: string
        searchPlaceholder: string
        unreachable: string
        noMatch: (query: string) => string
        installedTag: string
        generatedTag: string
        countCapped: (cap: number, total: number) => string
        count: (n: number) => string
        uninstall: (name: string) => string
        delete: (name: string) => string
        deleteTitle: (name: string) => string
        deleteBody: string
        deleteConfirm: string
        rename: (name: string) => string
        renameTitle: string
        renamePlaceholder: string
        renameSave: string
        exportPet: (name: string) => string
        adoptFailed: (slug: string) => string
        uninstallFailed: (slug: string) => string
        renameFailed: (slug: string) => string
        exportFailed: (slug: string) => string
        noneAvailable: string
        turnOnFailed: string
        turnOffFailed: string
      }
    }
    fieldLabels: Record<string, string>
    fieldDescriptions: Record<string, string>
    fieldOptionLabels: Record<string, Record<string, string>>
    providerDescriptions: Record<string, string>
    providerGroupNames: Record<string, string>
    soundNames: Record<string, string>
    appearanceExtras: {
      fromMarketplace: string
      chatWidthTitle: string
      chatWidthDesc: string
      chatWidthAria: string
      chatWidthPresets: Record<'1136' | '720' | '832' | '976' | 'full', string>
      fontSizeTitle: string
      fontSizeDesc: string
      fontSizeAria: string
      reset: string
      titlebarAlignTitle: string
      titlebarAlignDesc: string
      titlebarAlignOptions: Record<'center' | 'left' | 'right', string>
      searchThemesPlaceholder: string
      noMatchingThemes: (query: string) => string
      active: string
      themeDescriptions: Record<string, string>
    }
    computerUse: {
      platformNotes: Record<string, string>
      granted: string
      notGranted: string
      unknown: string
      readStatusFailed: string
      spawnFailed: string
      requestPermissionsFailed: string
      approveTitle: string
      approveMessage: string
      checkingStatus: string
      platformUnsupported: (platform: string) => string
      installDriverHint: string
      grantPermissionsHint: string
      macIdentityNote: string
      recheck: string
      accessibilityLabel: string
      accessibilityHint: string
      screenRecordingLabel: string
      screenRecordingHint: string
      driverHealth: string
      ready: string
      notReady: string
      readyHint: string
      waitingApproval: string
      grantPermissions: string
    }
    uninstall: {
      dangerZone: string
      checkingInstalled: string
      confirmTitle: string
      confirmConsequence: (consequence: string) => string
      appPathPrefix: string
      uninstalling: string
      confirmButton: string
      cancel: string
      title: string
      description: string
      couldNotStart: string
      modes: Record<'full' | 'gui' | 'lite', { title: string; description: string; consequence: string }>
    }
    customEndpoints: {
      title: string
      loadFailed: string
      saved: string
      saveFailed: string
      reachableWithCount: (count: number) => string
      reachable: string
      validationFailedMessage: string
      validationFailed: string
      activationFailed: string
      deleteConfirm: (name: string) => string
      deleteFailed: string
      active: string
      apiKeySet: string
      use: string
      deleteEndpoint: string
      emptyTitle: string
      emptyDesc: string
      editTitle: string
      addTitle: string
      nameLabel: string
      namePlaceholder: string
      providerIdLabel: string
      providerIdPlaceholder: string
      endpointUrlLabel: string
      defaultModelLabel: string
      contextLabel: string
      contextPlaceholder: string
      apiKeyLabel: string
      apiKeyKeepPlaceholder: string
      apiKeyOptionalPlaceholder: string
      useForNewChats: string
      discoverModels: string
      test: string
      save: string
      newEndpoint: string
    }
    memoryConfig: {
      loadFailed: string
      loadFailedWithError: (err: string) => string
      saveFieldFailed: (label: string) => string
      retry: string
      loading: string
      providerSettingsTitle: (label: string) => string
      fieldSet: (label: string) => string
      fieldNotSet: (label: string) => string
      fullConfig: string
      otherGroup: string
      savedTitle: (label: string) => string
      savedMessage: string
      saveFailed: (label: string) => string
      fullConfigTitle: (label: string) => string
      fullConfigDesc: (label: string, profile: string) => string
      configReference: (label: string) => string
      cancel: string
      saveChanges: string
      startConnectFailed: string
      startConnectFailedTitle: string
      connectTimedOut: string
      connectFailed: string
      connectViaOAuth: string
      reconnect: string
      connect: string
      apiKeySet: string
      oauthSet: string
      waitingBrowserConsent: string
      aboutFieldAria: (label: string) => string
      secretKeepPlaceholder: string
      secretSetBadge: string
      groups: Record<string, string>
      fields: Record<
        string,
        {
          label?: string
          description?: string
          info?: string
          placeholder?: string
          options?: Record<string, { label: string; description?: string }>
        }
      >
    }
    billing: {
      pageTitle: string
      sections: {
        plan: string
        paymentAndCredits: string
        usage: string
        invoices: string
      }
      summary: {
        balance: string
        plan: string
        autoRefill: string
        enabled: string
        off: string
      }
      loggedOut: {
        title: string
        description: string
        openPortal: string
      }
      noCard: {
        title: string
        description: string
        addCard: string
      }
      plan: {
        free: string
        perMonth: string
        creditsPerMonth: (credits: string) => string
        unavailableCaption: string
        changesTo: (tier: string, when: string) => string
        cancelsOn: (when: string) => string
        renewsOn: (when: string) => string
        noActiveSubscription: string
        changePlan: string
        viewPlans: string
        adjustPlan: string
        choose: string
        undo: string
        undoing: string
      }
      payment: {
        addPaymentMethod: string
        paymentMethod: string
        update: string
        description: string
      }
      buy: {
        title: string
        description: string
        button: string
        customAmountAria: string
        processingSettlement: string
        addedRefreshing: (amount: string) => string
      }
      autoRefill: {
        title: string
        description: string
        manage: string
        manageFromPortal: string
        turnOnFromPortal: string
        off: string
        enabled: string
        differentCard: string
        reconcile: string
        chargesOtherCard: (cardLabel: string) => string
        chargesAutomatically: (reloadTo: string, threshold: string) => string
        updated: string
        turnedOff: string
        thresholdLabel: string
        thresholdAria: string
        reloadToLabel: string
        reloadToAria: string
        turnOffConfirm: string
        turnOff: string
        disable: string
        cancel: string
        save: string
        saving: string
      }
      usage: {
        subscriptionRemainingOver: (zero: string, monthly: string, over: string) => string
        subscriptionRemaining: (remaining: string, monthly: string) => string
        subscriptionCreditsRemaining: string
        resetsOn: (when: string) => string
        subscriptionCredits: string
        doesNotExpire: string
        topUpCredits: string
        spentOfLimit: (spent: string, limit: string) => string
        monthlySpendCapUsed: string
        defaultCeiling: string
        monthlyRemoteSpending: string
        monthlySpendCap: string
        progressAria: (label: string) => string
      }
      cardProvenance: {
        autoRefillCard: string
        customerDefault: string
        subscriptionCard: string
      }
      actions: {
        openPortal: string
        openPortalExternal: string
        retry: string
        dismiss: string
      }
      plansView: {
        backAria: string
        title: string
        empty: string
        checkingChange: string
        cannotMakeChangeHere: string
        alreadyOnPlan: (tier: string) => string
        changePreview: (tier: string, effectiveAt: string) => string
        monthlyCreditsChange: (delta: string) => string
        cannotScheduleHere: string
        tryAgain: string
        scheduling: string
        confirmDowngrade: string
        cancel: string
        currentPlan: string
        scheduled: string
        downgrade: string
      }
      poller: {
        amountAdded: (amount: string) => string
        creditsAdded: string
        chargeFailed: string
        outcomeUnconfirmedTitle: string
        outcomeUnconfirmedBody: (message: string) => string
        couldNotCheckTitle: string
        couldNotCheckBody: string
        untrackedTitle: string
        untrackedBody: string
        stillProcessingTitle: string
        stillProcessingBody: string
        bankVerificationRequired: string
        cardExpired: string
        cardDeclined: string
        didNotGoThrough: (reason: string) => string
      }
      feedback: {
        openVerificationPage: string
        waitingVerificationLink: string
        verifyToContinue: string
      }
      amounts: {
        threshold: string
        reloadTo: string
        reloadMustExceedThreshold: string
        maxTwoDecimals: (label: string) => string
        mustExceedZero: (label: string) => string
        minimumIs: (label: string, min: string) => string
        maximumIs: (label: string, max: string) => string
      }
      stepUp: {
        notApprovedTitle: string
        notApprovedBody: string
        completeTitle: string
        completeBody: string
      }
      errors: {
        tryAgainInMins: (mins: number) => string
        tooManyChargesTitle: string
        tooManyChargesBody: (suffix: string) => string
        stripeTroubleTitle: string
        stripeTroubleBody: (suffix: string) => string
        cardConfirmationTitle: string
        cardConfirmationBody: string
        remoteSpendingApprovalTitle: string
        remoteSpendingApprovalBody: string
        adminStoppedRemote: string
        youStoppedRemote: string
        remoteStoppedTitle: string
        remoteStoppedBody: (who: string) => string
        sessionLoggedOutTitle: string
        sessionLoggedOutBody: string
        remoteSpendingOffTitle: string
        remoteSpendingOffBody: string
        adminRoleRequiredTitle: string
        adminRoleRequiredBody: string
        freshTopUpTitle: string
        freshTopUpBody: string
        noSavedCardTitle: string
        noSavedCardBody: string
        orgAccessDeniedTitle: string
        orgAccessDeniedBody: string
        spendCapReachedTitle: string
        spendCapReachedWithHeadroom: (remaining: string) => string
        spendCapReachedBody: string
        dailyPlanLimitTitle: string
        dailyPlanLimitBody: string
        endpointUnavailableTitle: string
        endpointUnavailableBody: string
        timedOutTitle: string
        timedOutBody: string
        connectionFailedTitle: string
        connectionFailedBody: string
        requestFailedTitle: string
        requestFailedBody: string
      }
    }
    misc: {
      pluginsUnavailable: string
      resolvePluginsFolderFailed: string
      openPluginsFolderFailed: string
      unknownError: string
      showOptionsAria: string
      searchDefaultPlaceholder: string
      searchEmptyDefault: string
      unknownValue: string
      unexpectedFlow: (flow: string) => string
      signInStatus: (status: string) => string
      getUserMediaUnavailable: string
      spawnFailed: string
    }
    about: {
      heading: string
      version: (value: string) => string
      versionUnavailable: string
      updates: string
      checkNow: string
      checking: string
      seeWhatsNew: string
      updateNow: string
      releaseNotes: string
      onLatest: string
      installing: string
      cantUpdate: string
      cantReach: string
      tapCheck: string
      updateReady: (count: number) => string
      lastChecked: (age: string) => string
      justNowSuffix: string
      automaticUpdates: string
      automaticUpdatesDesc: string
      branchCommit: (branch: string, commit: string) => string
      never: string
      justNow: string
      minAgo: (count: number) => string
      hoursAgo: (count: number) => string
      daysAgo: (count: number) => string
    }
    config: {
      none: string
      noneParen: string
      builtinOnly: string
      notSet: string
      commaSeparated: string
      searchPlaceholder: string
      noResults: string
      systemDefault: string
      loading: string
      emptyTitle: string
      emptyDesc: string
      failedLoad: string
      autosaveFailed: string
      imported: string
      invalidJson: string
      keepAwakeTitle: string
      keepAwakeDesc: string
      attachmentSizeTitle: string
      attachmentSizeDesc: string
      attachmentSizeUnit: string
      attachmentSizeLabel: string
    }
    quickEntry: {
      enabledTitle: string
      enabledDesc: string
      shortcutTitle: string
      shortcutDesc: string
      active: string
      takenBy: string
      invalidShortcut: string
    }
    voiceStudio: {
      micSectionTitle: string
      refreshDevices: string
      browserMicTitle: string
      browserMicDesc: string
      systemDefaultMic: string
      grantMicLabel: string
      testMic: string
      stopTestMic: string
      micTestFailed: string
      wakeMicTitle: string
      wakeMicDesc: string
      wakeMicAuto: string
      wakeMicRecommended16k: string
      wakeMicDefaultTag: string
      wakeMicVirtualWarning: (deviceName: string) => string
      wakeMicFallbackPlaceholder: string
      wakeMicCurrentLabel: (label: string) => string
      wakeSectionTitle: string
      statusListening: string
      statusSilent: string
      statusOff: string
      statusPending: string
      applyRestart: string
      restarting: string
      enableWakeTitle: string
      enableWakeDesc: string
      providerTitle: string
      providerDesc: string
      providerOpenWakeWord: string
      providerSherpa: string
      providerPorcupine: string
      owwModelTitle: string
      owwModelDesc: string
      owwModelCustomOption: string
      owwCustomPathPlaceholder: string
      phraseTitle: string
      phraseDescSherpa: string
      phraseDescLabel: string
      phrasePlaceholder: string
      sherpaLangTitle: string
      sherpaLangDesc: string
      sherpaLangAuto: string
      sherpaLangZh: string
      sherpaLangEn: string
      porcupineKeywordTitle: string
      porcupineKeywordDesc: string
      porcupineModelPathTitle: string
      porcupineModelPathDesc: string
      sensitivityTitle: string
      sensitivityDesc: string
      sensitivityLoose: string
      sensitivityStrict: string
      startNewSessionTitle: string
      startNewSessionDesc: string
    }
    credentials: {
      pasteKey: string
      pasteLabelKey: (label: string) => string
      optional: string
      enterValueFirst: string
      couldNotSave: string
      remove: string
      getKey: string
      saving: string
    }
    envActions: {
      actions: string
      manageInKeys: string
      docs: string
      hideValue: string
      revealValue: string
      replace: string
      set: string
      clear: string
    }
    gateway: {
      loading: string
      unavailableTitle: string
      unavailableDesc: string
      title: string
      envOverride: string
      intro: string
      appliesTo: string
      allProfiles: string
      defaultConnection: string
      profileConnection: (profile: string) => string
      envOverrideTitle: string
      envOverrideDesc: string
      modeTitle: string
      localTitle: string
      localDesc: string
      inheritTitle: string
      inheritDesc: string
      remoteTitle: string
      remoteDesc: string
      remoteAuthHint: string
      cloudTitle: string
      cloudDesc: string
      cloudSignInTitle: string
      cloudSignIn: string
      cloudSignedIn: string
      cloudNeedsSignIn: string
      cloudSignedInDesc: string
      cloudAgentsTitle: string
      cloudOrgPickerTitle: string
      cloudOrgSelect: string
      cloudOrgChange: string
      cloudOrgRole: (role: string) => string
      cloudLoadingAgents: string
      cloudNoAgents: { before: string; linkText: string; after: string }
      cloudRefresh: string
      cloudConnect: string
      cloudConnecting: string
      cloudDiscoverFailed: string
      cloudConnectFailed: string
      cloudSignInFailed: string
      cloudSignedOutTitle: string
      cloudSignedOutMessage: string
      cloudConnectedTitle: string
      cloudConnectedPill: string
      cloudConnectedTo: (name: string) => string
      cloudAgentProvisioning: string
      cloudStatusLabel: (status: string) => string
      remoteUrlTitle: string
      remoteUrlDesc: string
      probing: string
      probeError: string
      signedIn: string
      signIn: string
      signOut: string
      signInWith: (provider: string) => string
      authTitle: string
      authSignedInPassword: string
      authSignedInOauth: string
      authNeedsPassword: string
      authNeedsOauth: (provider: string) => string
      tokenTitle: string
      tokenDesc: string
      existingToken: (value: string) => string
      savedToken: string
      pasteSessionToken: string
      testRemote: string
      saveForRestart: string
      saveAndReconnect: string
      diagnostics: string
      diagnosticsDesc: string
      openLogs: string
      incompleteTitle: string
      incompleteSignIn: string
      incompleteToken: string
      incompleteSignInTest: string
      incompleteTokenTest: string
      enterUrlFirst: string
      restartingTitle: string
      savedTitle: string
      restartingMessage: string
      savedMessage: string
      connectedTo: (baseUrl: string, version?: string) => string
      reachableTitle: string
      signedOutTitle: string
      signedOutMessage: string
      failedLoad: string
      signInFailed: string
      signOutFailed: string
      testFailed: string
      applyFailed: string
      saveFailed: string
      sshTitle: string
      sshDesc: string
      sshTrustHint: string
      sshHostTitle: string
      sshHostDesc: string
      sshHostPick: string
      sshHostPickTitle: string
      sshHostPickDesc: string
      sshHostCustom: string
      sshUserTitle: string
      sshUserDesc: string
      sshUserPlaceholder: string
      sshPortTitle: string
      sshPortDesc: string
      sshKeyTitle: string
      sshKeyDesc: string
      sshHermesPathTitle: string
      sshHermesPathDesc: string
      sshHermesPathPlaceholder: string
      sshRemoteProfileTitle: string
      sshRemoteProfileDesc: string
      sshTestConnection: string
      sshConnect: string
      sshButtonsHint: string
      sshReachable: (host: string, platform: string) => string
      sshIncompleteHost: string
      sshErrUnreachable: string
      sshErrAuth: string
      sshErrHostKey: string
      sshErrNotInstalled: string
      sshErrPlatform: string
      sshErrTimeout: string
      sshErrUpdateRequired: string
      sshErrUnknown: string
    }
    keys: {
      loading: string
      failedLoad: string
      empty: string
    }
    mcp: {
      loading: string
      failedLoad: string
      nameRequiredTitle: string
      nameRequiredMessage: string
      objectRequired: string
      invalidJson: string
      saveFailed: string
      removeFailed: string
      gatewayUnavailableTitle: string
      gatewayUnavailableMessage: string
      reloadedTitle: string
      reloadedMessage: string
      reloadFailed: string
      savedTitle: string
      savedMessage: (name: string) => string
      newServer: string
      reload: string
      reloading: string
      emptyTitle: string
      emptyDesc: string
      disabled: string
      editServer: string
      name: string
      serverJson: string
      remove: string
      saveServer: string
      test: string
      testing: string
      testOk: (count: number) => string
      testFailed: string
      enableServer: (name: string) => string
      disableServer: (name: string) => string
      serverEnabled: (name: string) => string
      serverDisabled: (name: string) => string
      toggleFailed: (name: string, enabled: boolean) => string
      tabServers: string
      tabCatalog: string
      catalogLoading: string
      catalogLoadFailed: string
      catalogEmpty: string
      catalogInstalled: string
      catalogEnabled: string
      catalogNeedsInstall: string
      catalogInstall: string
      catalogInstalling: string
      catalogInstallStarted: (name: string) => string
      catalogInstallFailed: (name: string) => string
      catalogEnvPrompt: (name: string) => string
      catalogEnvRequired: string
      capabilitySummary: (tools: number, prompts: number, resources: number) => string
      statusConnecting: string
      statusNeedsAuth: string
      statusError: string
      statusOff: string
      allServers: string
      authenticatedTitle: string
      authenticatedMessage: (server: string, count: number) => string
      waitingForBrowser: string
      authenticate: string
      unsavedConnect: string
      enableTool: (tool: string) => string
      disableTool: (tool: string) => string
      noOutput: string
    }
    model: {
      loading: string
      appliesDesc: string
      provider: string
      model: string
      applying: string
      defaultsLabel: string
      reasoning: string
      reasoningOff: string
      defaultsFailed: string
      auxiliaryTitle: string
      resetAllToMain: string
      auxiliaryDesc: string
      setToMain: string
      change: string
      autoUseMain: string
      providerDefault: string
      fallbackAdd: string
      fallbackEmpty: string
      notInCatalog: string
      tasks: Record<string, AuxTaskCopy>
      staleAuxWarning: (count: number, names: string, providerLabel: string) => string
      otherProviders: string
      pasteKeyPlaceholder: (keyEnv: string) => string
      activate: string
      activating: string
      setUpProvider: (name: string) => string
      needsApiKeyHint: (name: string) => string
      browserSignInHint: (name: string) => string
      fallbackProviderName: string
      moa: {
        title: string
        description: string
        presetPlaceholder: string
        enabled: string
        setDefault: string
        newPresetPlaceholder: string
        addPreset: string
        defaultLabel: string
        referenceTitle: (index: number) => string
        toggleReferenceAria: (enabled: boolean, index: number) => string
        addReferenceModel: string
        aggregator: string
      }
    }
    providers: {
      connectAccount: string
      haveApiKey: string
      intro: string
      connected: string
      collapse: string
      connectAnother: string
      otherProviders: string
      disconnect: string
      disconnectInTerminal: string
      removeConfirm: (provider: string) => string
      removeExternalGeneric: (provider: string) => string
      removeKeyManaged: (provider: string) => string
      removeTerminalConfirm: (provider: string, command: string) => string
      removeTerminalRunning: (provider: string) => string
      removedTitle: string
      removedMessage: (provider: string) => string
      failedRemove: (provider: string) => string
      noProviderKeys: string
      searchKeys: string
      noKeysMatch: string
      localEndpoint: {
        title: string
        description: string
      }
      loading: string
    }
    sessions: {
      loading: string
      archivedTitle: string
      archivedIntro: string
      emptyArchivedTitle: string
      emptyArchivedDesc: string
      unarchive: string
      deletePermanently: string
      messages: (count: number) => string
      restored: string
      deleteConfirm: (title: string) => string
      autoArchiveTitle: string
      autoArchiveDesc: string
      autoArchiveDaysLabel: string
      autoArchiveDaysUnit: string
      autoArchiveFailed: string
      defaultDirTitle: string
      defaultDirDesc: string
      defaultDirUpdated: string
      defaultsTo: (label: string) => string
      change: string
      choose: string
      clear: string
      notSet: string
      failedLoad: string
      unarchiveFailed: string
      deleteFailed: string
      updateDirFailed: string
      clearDirFailed: string
    }
    toolsets: {
      loadingConfig: string
      savedTitle: string
      savedMessage: (key: string) => string
      removedTitle: string
      removedMessage: (key: string) => string
      failedSave: (key: string) => string
      failedRemove: (key: string) => string
      failedReveal: (key: string) => string
      removeConfirm: (key: string) => string
      set: string
      notSet: string
      selectedTitle: string
      selectedMessage: (provider: string) => string
      failedSelect: (provider: string) => string
      failedLoad: string
      noProviderOptions: string
      noProviders: string
      ready: string
      needsSignIn: string
      needsSetup: string
      activeBackend: string
      activeBackendHint: string
      useBackend: string
      nousIncluded: string
      nousAuthNeededTitle: string
      nousAuthNeededMessage: (provider: string) => string
      nousAuthSignIn: string
      nousAuthDoneTitle: string
      nousAuthDoneMessage: string
      nousAuthFailed: string
      noApiKeyRequired: string
      postSetupHint: (step: string) => string
      postSetupInstalledHint: string
      postSetupRun: string
      postSetupRerun: string
      postSetupInstalled: string
      postSetupRunning: string
      postSetupStarting: string
      postSetupCompleteTitle: string
      postSetupCompleteMessage: (step: string) => string
      postSetupErrorTitle: string
      postSetupErrorMessage: (step: string) => string
      postSetupFailed: (step: string) => string
      webSearchActive: (backend: string) => string
      webExtractActive: (backend: string) => string
      webCapabilityUnset: string
      webUseForSearch: string
      webUseForExtract: string
      webUsedForSearch: string
      webUsedForExtract: string
      webCapabilitySelectedMessage: (provider: string, capability: string) => string
      failedSelectCapability: (provider: string) => string
      loadingModels: string
      modelSectionTitle: string
      modelCount: (count: number) => string
      modelInUse: string
      modelDefault: string
      modelInactiveHint: string
      modelSelectedTitle: string
      modelSelectedMessage: (model: string) => string
      failedSelectModel: (model: string) => string
      terminalBackend: {
        sectionTitle: string
        loading: string
        failedLoad: string
        ready: string
        needsSetup: string
        unavailable: string
        inUse: string
        selectedTitle: string
        selectedMessage: (backend: string) => string
        failedSelect: (backend: string) => string
        needsSetupHint: string
      }
    }
  }

  skills: {
    tabSkills: string
    tabToolsets: string
    tabMcp: string
    tabHub: string
    all: string
    searchSkills: string
    searchToolsets: string
    refresh: string
    refreshing: string
    loading: string
    noSkillsTitle: string
    noSkillsDesc: string
    noToolsetsTitle: string
    noToolsetsDesc: string
    noDescription: string
    configured: string
    needsKeys: string
    visionModelHint: string
    visionModelLink: string
    toolsetsEnabled: (enabled: number, total: number) => string
    configureToolset: (label: string) => string
    toggleToolset: (label: string, enabled: boolean) => string
    skillsLoadFailed: string
    toolsetsRefreshFailed: string
    skillEnabled: string
    skillDisabled: string
    toolsetEnabled: string
    toolsetDisabled: string
    appliesToNewSessions: (name: string) => string
    failedToUpdate: (name: string) => string
    sortMostUsed: string
    sortAlpha: string
    sortMostUsedDesc: string
    sortLeastUsedAsc: string
    enableAll: string
    disableAll: string
    disableUnused: string
    bulkUpdated: (count: number) => string
    bulkNoChange: string
    usageCount: (count: number | string) => string
    provenance: Record<'agent' | 'bundled' | 'hub', string>
    emptyNoneFound: (noun: string) => string
    emptyNothingMatches: (query: string) => string
    emptyNoneAvailable: (noun: string) => string
    changesApplyNewSessions: string
    skillUpdated: string
    edit: string
    archive: string
    skillArchivedTitle: string
    skillArchivedMessage: string
    showFullDocument: (sizeLabel: string) => string
    collapseDocument: string
    hub: {
      searchPlaceholder: string
      search: string
      searching: string
      connectingHubs: string
      connectedHubs: string
      featured: string
      landingHint: string
      noResults: string
      resultCount: (count: number, ms: number | null) => string
      timedOut: (sources: string) => string
      installed: string
      install: string
      installing: string
      uninstall: string
      uninstalling: string
      updateAll: string
      updating: string
      preview: string
      scan: string
      scanning: string
      close: string
      files: string
      noReadme: string
      trust: Record<string, string>
      verdictSafe: string
      verdictCaution: string
      verdictDangerous: string
      policyAllow: string
      policyAsk: string
      policyBlock: string
      findings: (count: number) => string
      noFindings: string
      installStarted: (name: string) => string
      uninstallStarted: (name: string) => string
      updateStarted: string
      actionFailed: string
      actionLog: string
      loadFailed: string
      previewFailed: string
      scanFailed: string
      searchFailed: string
    }
    categories: Record<string, string>
    detailExtras: {
      toolsCount: (count: number) => string
      usedTimes: (formatted: string) => string
      enabled: string
      disabled: string
      clickToCopyPath: string
      copied: string
      copyPath: string
      instructionsHeading: string
      noInstructions: string
      mcpLogTabs: Record<'agent' | 'stdio', string>
      mcpApiKey: string
      mcpOAuth: string
      mcpInvalidObject: string
      mcpWrapServer: string
    }
  }

  starmap: {
    title: string
    subtitle: (nodes: number, clusters: number) => string
    close: string
    refresh: string
    memory: string
    filterAll: string
    filterUsed: string
    filterLearned: string
    viewGraph: string
    loadFailed: string
    loading: string
    emptyTitle: string
    emptyDesc: string
    share: string
    shareHint: string
    shareTitle: string
    sharePlaceholder: string
    copy: string
    copied: string
    importMap: string
    importBtn: string
    importEmpty: string
    importSuccess: (nodes: number) => string
    importedBadge: string
    resetToMine: string
    skill: string
    memoryNoun: string
    editItem: (noun: string) => string
    archiveSkill: string
    deleteMemory: string
    editDialogTitle: (label: string) => string
    deleteDialogTitle: (label: string) => string
    deleteMemoryDesc: string
    deleteConfirm: string
    cancel: string
    save: string
    saving: string
    invalidMapCode: string
    mapCodeNoun: string
    legendSkill: string
    legendMemory: string
    legendCaption: string
    unknownDate: string
    badgeProfileMemory: string
    badgeMemory: string
    badgeLearned: string
    badgePinned: string
    timelinePauseAria: string
    timelinePlayAria: string
    timelineScrubberAria: string
  }
  agents: {
    close: string
    title: string
    subtitle: string
    emptyTitle: string
    emptyDesc: string
    running: string
    failed: string
    done: string
    streaming: string
    files: string
    moreFiles: (count: number) => string
    delegation: (index: number) => string
    workers: (count: number) => string
    workersActive: (count: number) => string
    agentsCount: (count: number) => string
    activeCount: (count: number) => string
    failedCount: (count: number) => string
    toolsCount: (count: number) => string
    filesCount: (count: number) => string
    updatedAgo: (age: string) => string
    ageNow: string
    ageSeconds: (seconds: number) => string
    ageMinutes: (minutes: number) => string
    ageHours: (hours: number) => string
    ageDays: (days: number) => string
    durationSeconds: (seconds: string) => string
    durationMinutes: (minutes: number, seconds: number) => string
    tokens: (value: number | string) => string
  }

  commandCenter: {
    close: string
    paletteTitle: string
    back: string
    searchPlaceholder: string
    goTo: string
    goToSession: string
    branches: string
    projects: string
    openFolder: string
    openFolderAt: (path: string) => string
    newSessionInProject: (project: string) => string
    commands: string
    startInBranch: (branch: string) => string
    commandCenter: string
    appearance: string
    settings: string
    changeTheme: string
    changeColorMode: string
    pets: {
      title: string
      placeholder: string
      loading: string
      error: string
      staleBackend: string
      empty: string
      turnOff: string
      turnOn: string
      installed: string
      generatedTag: string
      adoptFailed: string
      toggleFailed: (enabled: boolean) => string
      noneAvailable: string
    }
    generatePet: {
      title: string
      placeholder: string
      promptHint: string
      readyHint: string
      generate: string
      generating: string
      retry: string
      hatch: string
      spawning: string
      hatching: string
      hatchingSub: string
      hatched: string
      hatchRow: (state: string, done: number, total: number) => string
      hatchComposing: string
      hatchSaving: string
      namePlaceholder: string
      staleBackend: string
      backgroundHint: string
      slowProviderHint: string
      remix: string
      remixConfirmTitle: string
      remixConfirmBody: string
      genericError: string
      referenceImageTooLarge: string
      referenceImageInvalid: string
      adopt: string
      startOver: string
    }
    installTheme: {
      title: string
      pageTitle: string
      placeholder: string
      loading: string
      error: string
      empty: string
      install: string
      installing: string
      installed: string
      installs: (count: string) => string
    }
    settingsFields: string
    mcpServers: string
    archivedChats: string
    sections: Record<'maintenance' | 'sessions' | 'system' | 'usage', string>
    sectionDescriptions: Record<'maintenance' | 'sessions' | 'system' | 'usage', string>
    nav: Record<'newChat' | 'settings' | 'skills' | 'messaging' | 'artifacts', { title: string; detail: string }>
    sectionEntries: Record<'sessions' | 'system' | 'usage', { title: string; detail: string }>
    providerNavigate: string
    providerSessions: string
    refresh: string
    refreshing: string
    noResults: string
    pinSession: string
    unpinSession: string
    exportSession: string
    deleteSession: string
    noSessions: string
    gatewayRunning: string
    gatewayStopped: string
    hermesActiveSessions: (version: string, count: number) => string
    restartGateway: string
    gatewayRestartFailed: string
    updateHermes: string
    vertexRegion: {
      autoFailover: string
      failoverHeading: string
      failoverOn: string
      failoverPinned: string
      pinnedShort: string
      placeholder: string
      regionLabels: Record<string, string>
      regionsHeading: string
      title: string
    }
    actionRunning: string
    actionDone: string
    actionFailed: string
    actionStartedWaiting: string
    loadingStatus: string
    recentLogs: string
    noLogs: string
    days: (count: number) => string
    statSessions: string
    statApiCalls: string
    statTokens: string
    statCached: string
    cacheHitRate: (percent: string) => string
    uncachedInputHint: (count: string) => string
    statCost: string
    actualCost: (cost: string) => string
    loadingUsage: string
    refreshingUsage: string
    noUsage: (period: number) => string
    retry: string
    dailyTokens: string
    input: string
    uncachedInput: string
    cachedTokens: string
    output: string
    totalTokensLabel: string
    cachedShare: (percent: string) => string
    noDailyActivity: string
    topModels: string
    noModelUsage: string
    topSkills: string
    noSkillActivity: string
    actions: (count: string) => string
    logFile: string
    logLevel: string
    logSearchPlaceholder: string
    maintenance: {
      runOps: string
      doctor: string
      doctorDesc: string
      securityAudit: string
      securityAuditDesc: string
      backup: string
      backupDesc: string
      debugShare: string
      debugShareDesc: string
      debugShareRunning: string
      debugShareLinks: string
      debugShareFailed: string
      copyLink: string
      linkCopied: string
      curator: string
      curatorDesc: string
      curatorPaused: string
      curatorActive: string
      curatorDisabled: string
      curatorLastRun: (when: string) => string
      curatorNeverRan: string
      pause: string
      resume: string
      runNow: string
      memoryData: string
      memoryDataDesc: string
      memoryProvider: (name: string) => string
      builtinMemory: string
      memoryFile: string
      userFile: string
      bytes: (size: string) => string
      empty: string
      resetMemory: string
      resetUser: string
      resetAll: string
      resetConfirm: (target: string) => string
      resetDone: (files: string) => string
      resetFailed: string
      actionStarted: (name: string) => string
      actionFailed: (name: string) => string
      running: string
      viewLog: string
    }
    logFiles: Record<'agent' | 'desktop' | 'errors' | 'gateway', string>
    logLevels: Record<'ALL' | 'ERROR' | 'INFO' | 'WARNING', string>
  }

  messaging: {
    search: string
    loading: string
    loadFailed: string
    states: Record<string, string>
    unknown: string
    hintPendingRestart: string
    hintGatewayStopped: string
    credentialsSet: string
    needsSetup: string
    gatewayStopped: string
    getCredentials: string
    openSetupGuide: string
    required: string
    recommended: string
    advanced: (count: number) => string
    noTokenNeeded: string
    enabled: string
    disabled: string
    unsavedChanges: string
    saving: string
    saveChanges: string
    saved: string
    replaceValue: string
    openDocs: string
    clearField: (key: string) => string
    enableAria: (name: string) => string
    disableAria: (name: string) => string
    platformEnabled: (name: string) => string
    platformDisabled: (name: string) => string
    restartToApply: string
    setupSaved: (name: string) => string
    restartToReconnect: string
    keyCleared: (key: string) => string
    setupUpdated: (name: string) => string
    failedUpdate: (name: string) => string
    failedSave: (name: string) => string
    failedClear: (key: string) => string
    pendingRequests: (count: number) => string
    pendingAria: (count: number) => string
    approvedUsers: (count: number) => string
    approve: string
    approving: string
    revoke: string
    revoking: string
    revokeAria: (name: string) => string
    revokeTitle: string
    revokeDesc: (name: string) => string
    approvedUser: (name: string) => string
    approvedHint: string
    revokedUser: (name: string) => string
    failedApprove: (name: string) => string
    failedRevoke: (name: string) => string
    pairingLockedOut: string
    waitingSince: (minutes: number) => string
    fieldCopy: Record<string, { label?: string; help?: string; placeholder?: string }>
    platformIntro: Record<string, string>
    platformDescriptions: Record<string, string>
    platformNames: Record<string, string>
  }

  webhooks: {
    search: string
    loading: string
    loadFailed: string
    subscriptions: (count: number) => string
    hint: string
    empty: string
    disabledTitle: string
    disabledBody: string
    enable: string
    enabling: string
    enabled: (name: string) => string
    disabled: (name: string) => string
    enableRow: string
    disableRow: string
    delete: string
    deleting: string
    deleted: string
    deleteTitle: string
    deleteDescPrefix: string
    deleteDescSuffix: string
    deleteFailed: (name: string) => string
    toggleFailed: (name: string, enabled: boolean) => string
    newSubscription: string
    restarting: string
    restartNeeded: string
    restartGateway: string
    restartingGateway: string
    restartFailed: (detail: string) => string
    enabledRestarting: string
    all: string
    deliverOnly: string
    createdTitle: string
    createdSecretHint: string
    webhookUrl: string
    secretOnce: string
    done: string
    fieldName: string
    fieldNamePlaceholder: string
    fieldDescription: string
    fieldDescriptionPlaceholder: string
    fieldEvents: string
    fieldEventsPlaceholder: string
    fieldSkills: string
    fieldSkillsPlaceholder: string
    fieldDeliver: string
    fieldDeliverOnly: string
    fieldPrompt: string
    fieldPromptPlaceholder: string
    nameRequired: string
    create: string
    creating: string
    created: string
    createFailed: (detail: string) => string
    copy: string
    deliverOptions: Record<string, string>
  }

  profiles: {
    close: string
    nameHint: string
    title: string
    count: (count: number) => string
    search: string
    loading: string
    newProfile: string
    importProfile: string
    exportProfile: string
    imported: string
    exported: string
    failedImport: string
    failedExport: string
    allProfiles: string
    showAllProfiles: string
    switchToProfile: (name: string) => string
    manageProfiles: string
    actions: string
    color: string
    colorFor: string
    setColor: (color: string) => string
    autoColor: string
    noProfiles: string
    selectPrompt: string
    refresh: string
    refreshing: string
    default: string
    skills: (count: number) => string
    env: string
    defaultBadge: string
    rename: string
    renameMenu: string
    editSoul: string
    copySetup: string
    copying: string
    modelLabel: string
    skillsLabel: string
    notSet: string
    soulDesc: string
    soulOptional: string
    soulPlaceholder: (mode: string) => string
    soulPlaceholderCloned: string
    soulPlaceholderEmpty: string
    unsavedChanges: string
    loadingSoul: string
    emptySoul: string
    saving: string
    saveSoul: string
    deleteTitle: string
    deleteDescPrefix: string
    deleteDescMid: string
    deleteDescSuffix: string
    deleting: string
    createDesc: string
    nameLabel: string
    cloneFrom: string
    cloneFromNone: string
    cloneFromDesc: string
    cloneFromDefault: string
    cloneFromDefaultDesc: string
    invalidName: (hint: string) => string
    nameRequired: string
    creating: string
    createAction: string
    renameTitle: string
    renameDescPrefix: string
    renameDescSuffix: string
    newNameLabel: string
    renaming: string
    created: string
    renamed: string
    deleted: string
    setupCopied: string
    soulSaved: string
    failedLoad: string
    failedDelete: string
    failedCopy: string
    failedLoadSoul: string
    failedSaveSoul: string
    failedCreate: string
    failedRename: string
  }

  cron: {
    close: string
    title: string
    count: (count: number) => string
    search: string
    loading: string
    states: Record<string, string>
    deliveryLabels: Record<string, string>
    scheduleLabels: Record<string, string>
    scheduleHints: Record<string, string>
    days: Record<string, string>
    dayFallback: (value: string) => string
    everyDayAt: (time: string) => string
    weekdaysAt: (time: string) => string
    everyDayOfWeekAt: (day: string, time: string) => string
    monthlyOnDayAt: (dayOfMonth: string, time: string) => string
    topOfHour: string
    everyHourAt: (minute: string) => string
    newCron: string
    emptyDescNew: string
    emptyDescSearch: string
    emptyTitleNew: string
    emptyTitleSearch: string
    last: string
    next: string
    noRuns: string
    manage: string
    showRuns: string
    hideRuns: string
    runHistory: string
    actionsTitle: string
    resume: string
    pause: string
    resumeTitle: string
    pauseTitle: string
    triggerNow: string
    edit: string
    deleteTitle: string
    deleteDescPrefix: string
    deleteDescSuffix: string
    deleting: string
    resumed: string
    paused: string
    triggered: string
    deleted: string
    created: string
    updated: string
    failedLoad: string
    failedUpdate: string
    failedTrigger: string
    failedDelete: string
    failedSave: string
    editTitle: string
    createTitle: string
    editDesc: string
    createDesc: string
    nameLabel: string
    namePlaceholder: string
    promptLabel: string
    promptPlaceholder: string
    frequencyLabel: string
    deliverLabel: string
    deliverNeedsHomeChannel: string
    modelLabel: string
    modelDefault: string
    customScheduleLabel: string
    customPlaceholder: string
    customHint: string
    optional: string
    promptRequired: string
    promptScheduleRequired: string
    scheduleRequired: string
    scriptOnlyEditHint: string
    saveChanges: string
    createAction: string
    tabs: {
      jobs: string
      blueprints: string
    }
    blueprints: {
      tab: string
      startFrom: string
      custom: string
      subtitle: string
      dialogDesc: string
      scheduleIt: string
      scheduling: string
      scheduled: string
      loading: string
      failedLoad: string
      emptyTitle: string
      emptyDesc: string
    }
  }

  artifacts: {
    search: string
    refresh: string
    refreshing: string
    indexing: string
    tabAll: string
    tabImages: string
    tabFiles: string
    tabLinks: string
    noArtifactsTitle: string
    noArtifactsDesc: string
    failedLoad: string
    openFailed: string
    itemsImage: string
    itemsLink: string
    itemsFile: string
    itemsGeneric: string
    zero: string
    rangeOf: (start: number, end: number, total: number) => string
    goToPage: (itemLabel: string, page: number) => string
    colTitleLink: string
    colTitleFile: string
    colTitleDefault: string
    colLocationLink: string
    colLocationFile: string
    colLocationDefault: string
    colSession: string
    kindImage: string
    kindFile: string
    kindLink: string
    chat: string
    copyUrl: string
    copyPath: string
  }

  artifactCard: {
    kind: Record<'code' | 'html' | 'svg', string>
    generating: (lines: number) => string
    versionBadge: (count: number) => string
    open: string
  }

  artifactPreview: {
    versionOf: (current: number, total: number) => string
    olderVersion: string
    newerVersion: string
    latest: string
    copyContent: string
    download: string
    openInBrowser: string
    openInBrowserFailed: string
    missingTitle: string
    missingBody: string
  }

  sidebar: {
    nav: Record<string, string>
    searchAria: string
    searchPlaceholder: string
    clearSearch: string
    noMatch: (query: string) => string
    results: string
    pinned: string
    sessions: string
    cronJobs: string
    groupAriaGrouped: string
    groupAriaUngrouped: string
    showProjects: string
    showSessions: string
    groupTitleGrouped: string
    groupTitleUngrouped: string
    allPinned: string
    shiftClickHint: string
    noWorkspace: string
    projectEmpty: string
    noSessions: string
    projects: {
      sectionLabel: string
      home: string
      newButton: string
      createTitle: string
      createDesc: string
      renameTitle: string
      addFolderTitle: string
      namePlaceholder: string
      foldersLabel: string
      ideaLabel: string
      ideaPlaceholder: string
      ideaGenerate: string
      ideaGenerating: string
      ideaShuffle: string
      noFolders: string
      addFolder: string
      primaryBadge: string
      removeFolder: string
      create: string
      menu: string
      menuRename: string
      menuAppearance: string
      noColor: string
      menuAddFolder: string
      menuSetActive: string
      menuDelete: string
      moveToProject: string
      movedTo: (name: string) => string
      moveFailed: string
      moveNoFolder: string
      moveNoProjects: string
      reveal: string
      copyPath: string
      removeFromSidebar: string
      createFailed: string
      staleBackend: string
      deleteConfirm: string
      startWork: string
      newWorktreeTitle: string
      newWorktreeDesc: string
      branchPlaceholder: string
      branchOff: () => { after: string; before: string }
      baseBranchPlaceholder: string
      baseBranchNone: string
      startWorkFailed: string
      worktreeProjectLabel: string
      worktreeProjectPlaceholder: string
      worktreeProjectNone: string
      convertBranch: string
      convertBranchTitle: string
      convertBranchDesc: string
      convertBranchPlaceholder: string
      convertBranchInstead: string
      branchOpenExisting: string
      branchSwitchHome: string
      branchCreateWorktree: string
      branchTrackRemote: string
      branchesLoading: string
      noBranches: string
      removeWorktree: string
      removeWorktreeFailed: string
      removeWorktreeConfirm: string
      removeWorktreeDirty: string
      forceRemove: string
      enter: (label: string) => string
      reorder: (label: string) => string
      toggle: (label: string, open: boolean) => string
      back: string
    }
    newSessionIn: (label: string) => string
    showMoreIn: (count: number, label: string) => string
    loading: string
    loadMore: string
    loadCount: (step: number) => string
    row: {
      pin: string
      unpin: string
      copyId: string
      export: string
      branchFrom: string
      rename: string
      archive: string
      newWindow: string
      hideTabBar: string
      openInNewTab: string
      openInSplit: string
      copyIdFailed: string
      sessionActions: string
      sessionRunning: string
      needsInput: string
      waitingForAnswer: string
      finishedUnread: string
      backgroundRunning: string
      handoffOrigin: (platform: string) => string
      ownedByProfile: (profile: string) => string
      renamed: string
      renameFailed: string
      renameTitle: string
      renameDesc: string
      untitledPlaceholder: string
      untitledChat: (id: string) => string
      ageNow: string
      ageDay: string
      ageHour: string
      ageMin: string
    }
    dateDivider: {
      today: string
      yesterday: string
      thisWeek: string
      lastWeek: string
      thisMonth: string
    }
  }

  composer: {
    message: string
    wakingProfile: (profile: string) => string
    placeholderStarting: string
    placeholderReconnecting: string
    placeholderFollowUp: string
    newSessionPlaceholders: readonly string[]
    followUpPlaceholders: readonly string[]
    startVoice: string
    openDirective: string
    queueMessage: string
    steer: string
    stop: string
    send: string
    speaking: string
    transcribing: string
    thinking: string
    muted: string
    listening: string
    muteMic: string
    unmuteMic: string
    stopListening: string
    stopShort: string
    endConversation: string
    endShort: string
    stopDictation: string
    transcribingDictation: string
    voiceDictation: string
    speakReplies: string
    stopSpeakingReplies: string
    wakeWordListening: (phrase: string) => string
    wakeWordOff: (phrase: string) => string
    wakeWordPausedVoice: (phrase: string) => string
    wakeWordReasonDisabled: string
    wakeWordReasonDisabledForSurface: string
    wakeWordReasonOwned: string
    wakeWordReasonUnavailable: string
    wakeWordArming: string
    wakeWordClientMicFailed: string
    lookupLoading: string
    lookupNoMatches: string
    lookupTry: string
    lookupOr: string
    commonCommands: string
    hotkeys: string
    helpFooter: string
    commandDescs: Record<string, string>
    hotkeyDescs: Record<string, string>
    slashGroups: Record<string, string>
    slashDescriptions: Record<string, string>
    slashBrowseAllSessions: string
    slashSkinList: string
    slashSkinNext: string
    referenceKinds: Record<string, string>
    attachUrlTitle: string
    attachUrlDesc: string
    urlPlaceholder: string
    urlHintPre: string
    attach: string
    queued: (count: number) => string
    queuedPaused: (count: number) => string
    attachmentOnly: string
    emptyTurn: string
    attachments: (count: number) => string
    editingInComposer: string
    editingQueuedInComposer: string
    queueEdit: string
    queueSendNext: string
    queueSend: string
    queueDelete: string
    queueResume: string
    queueResumeTip: string
    queueStuckTitle: string
    queueStuckBody: string
    previewUnavailable: string
    previewLabel: (label: string) => string
    couldNotPreview: (label: string) => string
    removeAttachment: (label: string) => string
    dictating: string
    preparingAudio: string
    speakingResponse: string
    readingAloud: string
    themeSuggestions: string
    noMatchingThemes: string
    themeTryPre: string
    themeTryPost: string
    attachLabel: string
    files: string
    folder: string
    images: string
    pasteImage: string
    url: string
    promptSnippets: string
    tipPre: string
    tipPost: string
    snippetsTitle: string
    snippetsDesc: string
    snippets: Record<string, { label: string; description: string; text: string }>
    dropFiles: string
    dropSession: string
  }

  statusStack: {
    agents: string
    background: (count: number) => string
    goalActive: string
    goalDone: string
    goalPaused: string
    goalWaiting: string
    subagents: (count: number) => string
    todos: (done: number, total: number) => string
    running: string
    stop: string
    dismiss: string
    exit: (code: number) => string
    coding: {
      title: string
      noBranch: string
      detached: string
      clean: string
      changed: (count: number) => string
      ahead: (count: number) => string
      behind: (count: number) => string
      review: string
      close: string
      openChanges: string
      openFile: string
      stage: string
      unstage: string
      stageAll: string
      viewAsTree: string
      viewAsList: string
      revert: string
      revertAll: string
      revertConfirm: string
      revertAllConfirm: string
      staged: string
      noChanges: string
      notRepo: string
      noDiff: string
      scopeUncommitted: string
      scopeBranch: string
      scopeLastTurn: string
      commit: string
      commitAndPush: string
      commitPlaceholder: string
      generateCommitMessage: string
      stopGenerating: string
      createPr: string
      openPr: string
      ghMissing: string
      agentShip: string
      agentShipPrompt: string
      newBranch: string
      branchOffFrom: (base: string) => string
      switchTo: (branch: string) => string
      switchFailed: (branch: string) => string
      worktrees: string
    }
  }

  updates: {
    stages: Record<string, string>
    checking: string
    checkFailedTitle: string
    tryAgain: string
    notAvailableTitle: string
    unsupportedMessage: string
    connectionRetry: string
    latestBody: string
    latestBodyBackend: string
    allSetTitle: string
    availableTitle: string
    availableBody: string
    availableTitleBackend: string
    availableBodyBackend: string
    availableBodyNoChangelog: string
    updateNow: string
    maybeLater: string
    moreChanges: (count: number) => string
    manualTitle: string
    manualBody: string
    manualPickedUp: string
    /** GUI/backend skew (#45205): backend updated but the running desktop app
     *  package (AppImage/.deb/.rpm) was not changed and must be reinstalled. */
    guiSkewTitle: string
    guiSkewBody: string
    copy: string
    copied: string
    done: string
    applyingBody: string
    applyingBodyBackend: string
    applyingClose: string
    errorTitle: string
    errorBody: string
    notNow: string
    applyStatus: {
      preparing: string
      pulling: string
      restarting: string
      notAvailable: string
      failed: string
      noReturn: string
    }
  }

  install: {
    stageStates: Record<string, string>
    oneTimeTitle: string
    unsupportedDesc: (platform: string) => string
    installCommand: string
    copyCommand: string
    viewDocs: string
    installTo: string
    retryAfterRun: string
    setupChoiceTitle: string
    setupChoiceDesc: string
    connectExistingTitle: string
    connectExistingShort: string
    connectExistingDesc: string
    installLocalTitle: string
    installLocalDesc: string
    localStartUnavailable: string
    remoteSetupTitle: string
    remoteSetupDesc: string
    remoteUrlTitle: string
    remoteUrlDesc: string
    remoteUrlPlaceholder: string
    probing: string
    probeError: string
    identityProvider: string
    authTitle: string
    authNeedsOauth: (provider: string) => string
    authSignedIn: string
    connected: string
    signIn: string
    signInWith: (provider: string) => string
    enterUrlFirst: string
    signInIncomplete: string
    tokenTitle: string
    tokenDesc: string
    pasteSessionToken: string
    incompleteSignInTest: string
    incompleteTokenTest: string
    testConnection: string
    testSucceeded: (baseUrl: string, version?: string) => string
    applyRemote: string
    backToSetup: string
    failedTitle: string
    settingUpTitle: string
    finishingTitle: string
    failedDesc: string
    activeDesc: string
    progress: (completed: number, total: number) => string
    currentStage: (stage: string) => string
    fetchingManifest: string
    error: string
    hideOutput: string
    showOutput: string
    lines: (count: number) => string
    noOutput: string
    cancelling: string
    cancelInstall: string
    transcriptSaved: string
    copiedOutput: string
    copyOutput: string
    reloadRetry: string
  }

  onboarding: {
    headerTitle: string
    headerDesc: string
    preparingInstall: string
    starting: string
    lookingUpProviders: string
    collapse: string
    otherProviders: string
    haveApiKey: string
    chooseLater: string
    recommended: string
    connected: string
    featuredPitch: string
    fireworksPitch: string
    openRouterPitch: string
    apiKeyOptions: Record<string, { short: string; description: string }>
    backToSignIn: string
    getKey: string
    replaceCurrent: string
    pasteApiKey: string
    localApiKeyPlaceholder: string
    couldNotSave: string
    connecting: string
    update: string
    flowSubtitles: Record<string, string>
    startingSignIn: (provider: string) => string
    verifyingCode: (provider: string) => string
    connectedProvider: (provider: string) => string
    connectedPicking: (provider: string) => string
    signInFailed: string
    pickDifferentProvider: string
    signInWith: (provider: string) => string
    openedBrowser: (provider: string) => string
    authorizeThere: string
    copyAuthCode: string
    pasteAuthCode: string
    reopenAuthPage: string
    autoBrowser: (provider: string) => string
    reopenSignInPage: string
    waitingAuthorize: string
    externalPending: (provider: string) => string
    signedIn: string
    deviceCodeOpened: (provider: string) => string
    reopenVerification: string
    copy: string
    defaultModel: string
    freeTier: string
    pro: string
    free: string
    price: (input: string, output: string) => string
    change: string
    startChatting: string
    docs: (provider: string) => string
  }

  modelPicker: {
    title: string
    current: string
    unknown: string
    search: string
    noModels: string
    addProvider: string
    loadFailed: string
    noAuthenticatedProviders: string
    pro: string
    proNeedsSubscription: string
    free: string
    freeTier: string
    priceTitle: string
    wasPrice: string
  }

  modelVisibility: {
    title: string
    search: string
    noAuthenticatedProviders: string
    addProvider: string
  }

  shell: {
    windowControls: string
    paneControls: string
    appControls: string
    modelMenu: {
      search: string
      noModels: string
      editModels: string
      refreshModels: string
      fast: string
    }
    modelOptions: {
      noOptions: string
      options: string
      thinking: string
      fast: string
      effort: string
      minimal: string
      low: string
      medium: string
      high: string
      xhigh: string
      max: string
      ultra: string
      updateFailed: string
      fastFailed: string
    }
    gatewayMenu: {
      gateway: string
      connected: string
      connecting: string
      offline: string
      inferenceReady: string
      inferenceNotReady: string
      checkingInference: string
      disconnected: string
      openSystem: string
      connection: (label: string) => string
      recentActivity: string
      viewAllLogs: string
      messagingPlatforms: string
    }
    approvalMode: {
      title: string
      ariaLabel: (mode: string) => string
      manual: string
      manualDescription: string
      smart: string
      smartDescription: string
      off: string
      offDescription: string
    }
    statusbar: {
      unknown: string
      restart: string
      update: string
      updateInProgress: string
      commitsBehind: (count: number, branch: string) => string
      desktopVersion: (version: string) => string
      backendVersion: (version: string) => string
      clientLabel: (version: string) => string
      connectionSsh: (host: string) => string
      connectionRemote: (host: string) => string
      connectionCloud: (host: string) => string
      connectionCloudTooltip: (host: string) => string
      connectionSshTooltip: (host: string) => string
      connectionRemoteTooltip: (host: string) => string
      backendLabel: (version: string) => string
      commit: (sha: string) => string
      branch: (branch: string) => string
      closeCommandCenter: string
      openCommandCenter: string
      showTerminal: string
      hideTerminal: string
      gateway: string
      gatewayReady: string
      gatewayNeedsSetup: string
      gatewayChecking: string
      gatewayConnecting: string
      gatewayOffline: string
      gatewayRestarting: string
      gatewayTitle: string
      customizeTitle: string
      hideStatusbar: string
      toggleApprovalMode: string
      toggleBackendVersion: string
      toggleCommandCenter: string
      toggleContextUsage: string
      toggleRunningTimer: string
      toggleSessionTimer: string
      toggleTerminal: string
      toggleVersion: string
      toggleWorkspace: string
      agents: string
      closeAgents: string
      openAgents: string
      subagents: (count: number) => string
      failed: (count: number) => string
      running: (count: number) => string
      cron: string
      openCron: string
      webhooks: string
      openWebhooks: string
      starmap: string
      openStarmap: string
      turnRunning: string
      contextUsage: string
      contextUsagePanel: {
        cacheHit: string
        categories: {
          conversation: string
          mcp: string
          memory: string
          rules: string
          skills: string
          subagent_definitions: string
          system_prompt: string
          tool_definitions: string
        }
        empty: string
        lastTurnTps: string
        loading: string
        pendingTurn: string
        percentFull: (percent: number) => string
        sessionCacheHit: string
        sessionTokenBreakdown: (uncached: string, output: string) => string
        sessionTokens: string
        title: string
        tokenSummary: (used: string, max: string) => string
        vertexRegion: string
      }
      session: string
      yoloOn: string
      yoloOff: string
      modelNone: string
      noModel: string
      switchModel: string
      openModelPicker: string
      modelPinned: string
      modelTitle: (provider: string, model: string) => string
      providerModelTitle: (provider: string, model: string) => string
    }
  }

  rightSidebar: {
    aria: string
    panelsAria: string
    files: string
    terminal: string
    noFolderSelected: string
    changeCwdTitle: string
    remotePickerTitle: string
    remotePickerDescription: string
    remotePickerSelect: string
    folderTip: (cwd: string) => string
    openFolder: string
    refreshTree: string
    collapseAll: string
    previewUnavailable: string
    couldNotPreview: (path: string) => string
    noProjectTitle: string
    noProjectBody: string
    noProjectOpen: string
    noDiffs: string
    unreadableTitle: string
    unreadableBody: (error: string) => string
    emptyTitle: string
    emptyBody: string
    treeErrorTitle: string
    treeErrorBody: string
    tryAgain: string
    loadingTree: string
    loadingFiles: string
    terminalHide: string
    terminalsAria: string
    terminalNew: string
    terminalCloseOthers: string
    terminalCloseAll: string
    addToChat: string
  }

  preview: {
    tab: string
    closePane: string
    loading: string
    unavailable: string
    opening: string
    hide: string
    openPreview: string
    openInBrowser: string
    linkHint: string
    sourceLineTitle: string
    source: string
    renderedPreview: string
    diff: string
    unknownSize: string
    binaryTitle: string
    binaryBody: (label: string) => string
    largeTitle: string
    largeBody: (label: string, size: string) => string
    previewAnyway: string
    truncated: string
    noInlineTitle: string
    noInlineBody: (mimeType: string) => string
    edit: string
    editing: string
    unsavedChanges: string
    saveFailed: (message: string) => string
    diskChangedTitle: string
    diskChangedBody: string
    overwrite: string
    discardReload: string
    console: {
      deselect: string
      select: string
      copyFailed: string
      copyEntry: string
      sendEntry: string
      messages: (count: number) => string
      resize: string
      title: string
      selected: (count: number) => string
      sendToChat: string
      copySelected: string
      copyAll: string
      copy: string
      clear: string
      empty: string
      promptHeader: string
      sentTitle: string
      sentMessage: (count: number) => string
    }
    web: {
      appFailedToBoot: string
      serverNotFound: string
      failedToLoad: string
      tryAgain: string
      restarting: string
      askRestart: string
      lookingRestart: (taskId: string) => string
      restartingTitle: string
      restartingMessage: string
      startRestartFailed: (message: string) => string
      restartFailed: string
      hideConsole: string
      showConsole: string
      hideDevTools: string
      openDevTools: string
      finishedRestarting: (message?: string) => string
      failedRestarting: (message: string) => string
      unknownError: string
      restartedTitle: string
      reloadingNow: string
      restartFailedTitle: string
      restartFailedMessage: string
      stillWorking: string
      workspaceReloading: string
      fileChanged: (url: string) => string
      filesChanged: (count: number, url: string) => string
      watchFailed: (message: string) => string
      moduleMimeDescription: string
      loadFailedConsole: (code: number | undefined, message: string) => string
      unreachableDescription: string
      openTarget: (url: string) => string
      fallbackTitle: string
    }
  }

  zones: {
    showHeader: string
    hideHeader: string
    minimize: string
    restore: string
    closeRunningTitle: string
    closeRunningBody: string
    closeRunningConfirm: string
    reload: string
    closeOthers: string
    closeToRight: string
    closeAll: string
    newSessionTab: string
    pluginDisabled: (pluginId: string) => string
    pluginDisabledBody: string
    missingPane: (paneId: string) => string
    editTitle: string
    editHint: string
    reset: string
    templates: string
    custom: string
    newGridLayout: string
    saveCurrentAs: string
    nameLayoutPlaceholder: string
    deletePreset: (name: string) => string
    zoneEditorTitle: string
    editorHintPre: string
    editorHintPost: string
    templateColumns: string
    templateRows: string
    templateGrid: string
    templatePriority: string
    zoneTag: (index: number) => string
    mergeZones: (count: number) => string
    customZoneName: (count: number) => string
    layoutNamePlaceholder: (fallback: string) => string
    saveApply: string
    notExpressible: string
    zoneCount: (count: number) => string
    tabCount: (count: number) => string
  }

  assistant: {
    thread: {
      loadingSession: string
      showEarlier: string
      loadingResponse: string
      resumeWhenBackgroundDone: (count: number) => string
      thinking: string
      thought: string
      thoughtBriefly: string
      thoughtFor: (duration: string) => string
      today: (time: string) => string
      yesterday: (time: string) => string
      copy: string
      refresh: string
      moreActions: string
      branchNewChat: string
      react: string
      dismissError: string
      filesChanged: (count: number) => string
      reviewChanges: string
      readAloudFailed: string
      preparingAudio: string
      stopReading: string
      readAloud: string
      editMessage: string
      expandMessage: string
      scrollToBottom: string
      stop: string
      restorePrevious: string
      restoreCheckpoint: string
      restoreFromHere: string
      restoreTitle: string
      restoreBody: string
      restoreConfirm: string
      restoreNext: string
      goForward: string
      sendEdited: string
      attachingFile: string
    }
    approval: {
      gatewayDisconnected: string
      sendFailed: string
      run: string
      command: string
      moreOptions: string
      allowSession: string
      alwaysAllowMenu: string
      jumpToApproval: string
      reject: string
      alwaysTitle: string
      alwaysDescription: (pattern: string) => string
      alwaysAllow: string
    }
    clarify: {
      notReady: string
      gatewayDisconnected: string
      sendFailed: string
      loadingQuestion: string
      other: string
      placeholder: string
      skip: string
      skipped: string
      continueLabel: string
      lateAnswer: (question: string, choice: string) => string
      lateAnswerTip: string
      lateAnswerHint: string
    }
    tool: {
      copyCode: string
      renderingImage: string
      copyOutput: string
      copyCommand: string
      copyContent: string
      copyUrl: string
      copyResults: string
      copyQuery: string
      copyFile: string
      copyPath: string
      outputAlt: string
      rawResponse: string
      copyActivity: string
      recoveredOne: string
      recoveredMany: (count: number) => string
      failedOne: string
      failedMany: (count: number) => string
      statusRunning: string
      statusError: string
      statusRecovered: string
      statusDone: string
      /** Over-budget / rejected memory write title — not "Saved to memory". */
      memoryWriteNoted: string
      actions: {
        read: string
        reading: string
        opened: string
        opening: string
        failedToOpen: string
        searched: string
        searching: string
        ran: string
        running: string
        ranCode: string
        runningCode: string
      }
      prefixes: {
        browser: string
        web: string
      }
      titleTemplates: {
        actionCommand: (action: string, command: string) => string
        actionQuoted: (action: string, value: string) => string
        actionTarget: (action: string, target: string) => string
        prefixedDone: (prefix: string, action: string) => string
        runningPrefixedTool: (prefix: string, action: string) => string
        runningTool: (action: string) => string
      }
      titles: Record<ToolTitleKey, ToolTitleCopy>
    }
  }

  prompts: {
    gatewayDisconnected: string
    sudoSendFailed: string
    secretSendFailed: string
    sudoTitle: string
    sudoDesc: string
    sudoPlaceholder: string
    secretTitle: string
    secretDesc: string
    secretPlaceholder: string
  }

  desktop: {
    audioReadFailed: string
    sessionUnavailable: string
    createSessionFailed: string
    promptFailed: string
    providerCredentialRequired: string
    emptySlashCommand: string
    desktopCommands: string
    skillCommandsAvailable: (count: number) => string
    warningLine: (message: string) => string
    yoloArmed: string
    yoloOff: string
    yoloSystem: (active: boolean) => string
    yoloTitle: string
    yoloToggleFailed: string
    profileStatus: (current: string) => string
    unknownProfile: string
    noProfileNamed: (target: string, available: string) => string
    newChatsProfile: (name: string) => string
    setProfileFailed: string
    sttDisabled: string
    stopFailed: string
    regenerateFailed: string
    editFailed: string
    resumeFailed: string
    resumeStrandedTitle: string
    resumeStrandedBody: string
    resumeRetry: string
    nothingToBranch: string
    branchNeedsChat: string
    sessionBusy: string
    branchStopCurrent: string
    branchNoText: string
    branchTitle: (n: number) => string
    branchFailed: string
    deleteFailed: string
    archived: string
    archiveFailed: string
    cwdChangeFailed: string
    cwdStagedTitle: string
    cwdStagedMessage: string
    modelSwitchFailed: string
    sessionExported: string
    sessionExportFailed: string
    imageSaved: string
    downloadStarted: string
    restartToUseSaveImage: string
    restartToSaveImages: string
    imageDownloadFailed: string
    openImage: string
    downloadImage: string
    savingImage: string
    copyImage: string
    imageCopied: string
    copyImageFailed: string
    copyImagePath: string
    imagePathCopied: string
    revealImageLocation: string
    revealImageLocationFailed: string
    enterFullscreen: string
    exitFullscreen: string
    resetZoom: string
    imagePreviewFailed: string
    imageAttach: string
    imageWriteFailed: string
    imageAttachFailed: string
    attachImages: string
    clipboard: string
    noClipboardImage: string
    clipboardPasteFailed: string
    dropFiles: string
    handoff: {
      pickPlatform: string
      success: (platform: string) => string
      systemNote: (platform: string) => string
      failed: (error: string) => string
      timedOut: string
    }
  }

  errors: {
    genericFailure: string
    boundaryTitle: string
    boundaryDesc: string
    reloadWindow: string
    openLogs: string
  }

  ui: {
    search: {
      clear: string
    }
    pagination: {
      label: string
      previous: string
      previousAria: string
      next: string
      nextAria: string
    }
    sidebar: {
      title: string
      description: string
      toggle: (open: boolean) => string
    }
    zoom: {
      zoomOut: string
      reset: string
      zoomIn: string
      close: string
    }
    systemMessage: {
      steered: string
      interruptedByUser: string
      modelChanged: string
    }
    reactions: {
      moreEmoji: string
      reactedByHermes: string
      removeReaction: (emoji: string) => string
    }
    timeline: {
      label: string
    }
    embed: {
      openDiagram: string
    }
    sessionTile: {
      openFailed: string
    }
    modelCatalog: {
      moaPresets: string
    }
    tool: {
      searchLabel: string
    }
  }

  quickEntry: {
    placeholder: string
    disconnectedPlaceholder: string
    sendTo: string
    currentChat: string
    newSession: string
    ariaLabel: string
    targetSessionAria: string
  }

  pet: {
    generateUnavailable: {
      title: string
      description: string
      setupButton: string
      grabKeyFrom: string
    }
    emptyHint: {
      examples: readonly string[]
      promptPrefix: (example: string) => string
    }
    referenceChip: {
      fallbackName: string
      removeAria: string
    }
    addReference: string
    overlay: {
      placeholder: string
      openInHermes: string
    }
    eggHatch: {
      progressAria: string
      cancel: string
    }
    sprite: {
      ariaWithName: (name: string) => string
      ariaFallback: string
    }
    bubbles: {
      run: readonly string[]
      review: readonly string[]
      failed: readonly string[]
      waiting: readonly string[]
    }
    toasts: {
      fallbackName: string
      viewAction: string
      noDraftsError: string
      customPetFallback: string
      draftsReadyTitle: string
      draftsReadyMessage: string
      generateFailedError: string
      generateFailedTitle: string
      generateFailedMessage: string
      noHatchPreviewError: string
      hatchedTitle: string
      hatchedMessage: string
      hatchFailedError: string
      hatchFailedTitle: string
      hatchFailedMessage: string
      adoptFailedError: string
      adoptFailedMessage: string
      galleryUnreachable: string
    }
  }

  chatExtras: {
    newSession: string
    untitledSession: string
    addContext: string
    preview: string
    browser: string
    artifacts: string
    messaging: string
    capabilities: string
    kanbanGroup: string
    noPageAt: (path: string) => string
    splitDirections: Record<'down' | 'left' | 'right' | 'up', string>
    reorderSessionAria: (title: string) => string
    voiceStop: string
    consoleLevels: Record<'error' | 'info' | 'log' | 'warn', string>
    intro: {
      fallbackPairs: readonly { headline: string; body: string }[]
      personalityTemplates: readonly {
        headline: (label: string) => string
        body: (label: string) => string
      }[]
      quickStarters: readonly { label: string; prompt: string }[]
    }
    previewErrors: {
      openTargetFailed: (target: string) => string
      bridgeUnavailable: string
      writeArtifactFailed: string
      invalidPdfUrl: string
      invalidPdfType: string
      invalidPdfPayload: string
      invalidPdfHeader: string
      pdfRequiresObjectUrl: string
      fetchImageFailed: (status: number) => string
      imageClipboardUnavailable: string
      clipboardUnavailable: string
      jsonFormattingDisabled: string
    }
    generatedImageAlt: string
    defaultImagePrompt: string
    noActiveSessionRestore: string
    restoreUnavailable: string
    restoreFailed: string
    rewindQueued: string
    rewindMessageNotFound: string
    rewindEmptyMessage: string
    noActiveSessionRestart: string
    restartNoTaskId: string
    hermesReportedError: string
    hermesErrorTitle: string
    dangerousCommandFallback: string
    delegatedTask: string
    delegatedTaskIndexed: (index: number) => string
    moaReferenceIndexed: (index: number, total: number, label: string) => string
    moaReference: (label: string) => string
    moaReferenceFallback: string
    moaRefsProgressWithLabel: (done: number, total: number, label: string) => string
    moaRefsProgress: (done: number, total: number) => string
    moaAggregating: string
    systemEvents: {
      resumedInterruptedTurn: string
      backgroundWorkFinished: string
      backgroundAgentsFinished: (count: number) => string
    }
    mediaPrefixes: {
      image: string
      audio: string
      video: string
      file: string
      preview: string
    }
    gatewayNoFileData: string
    speechOmittedCode: string
    speechLink: string
    projectIdeaTemplates: Record<string, { label: string; idea: string }>
  }

  assistantExtras: {
    status: {
      summarizingThread: string
      thinking: string
    }
    reactions: {
      searchPlaceholder: string
      loadingEmoji: string
      noEmojiFound: string
    }
    userMessage: {
      outputSummary: string
    }
    runSummary: {
      categories: Record<
        'command' | 'delegate' | 'edit' | 'explore' | 'tool',
        { past: string; active: string; singular: string; plural: string }
      >
      listSeparator: string
    }
    tool: {
      payload: string
      argumentsLabel: string
      resultLabel: string
      searchResults: string
      exitCode: (code: number) => string
      stdout: string
      stderr: string
      toolCall: string
      errorDetails: string
      details: string
      snapshotSummary: string
      durationLine: (duration: string) => string
      durationPrefix: string
      truncatedNotice: (omitted: string) => string
      returnedError: string
      returnedSuccessFalse: string
      returnedStatus: (status: string) => string
      commandFailedExit: (code: number) => string
      buttonsCount: (count: number) => string
      linksCount: (count: number) => string
      inputsCount: (count: number) => string
      topControls: (stats: string, controls: string) => string
      noCronJobs: string
      cronJobCount: (count: number) => string
      cronManageFallback: string
      cronAction: (action: string) => string
      noCronJobsScheduled: string
      cronJobFallback: string
      cronSchedule: string
      cronRepeat: string
      cronDelivery: string
      cronNextRun: string
      navigatedInBrowser: string
      capturedSnapshot: string
      clickedOnPage: string
      clickedInternalRef: (ref: string) => string
      clickedTarget: (target: string) => string
      fieldLabel: (field: string) => string
      valueLabel: (value: string) => string
      filledPageInput: string
      queryLabel: (query: string) => string
      queriedWebSources: string
      executedCommand: string
      changedFile: string
      fetchedWebpage: string
      countNouns: Record<string, { singular: string; plural: string }>
      summaryItemsCount: (n: number) => string
      summaryFieldsCount: (n: number) => string
      summaryMoreItems: (n: number) => string
      summaryMoreFields: (n: number) => string
      moreCommands: (first: string, extra: number) => string
    }
    markdown: {
      fetchMediaFailed: (name: string) => string
      openMediaFile: (kind: string) => string
      mediaKinds: { audio: string; video: string }
      openItem: (name: string) => string
      loadingItem: (name: string) => string
      imageFallback: string
      loadImageFailed: (name: string) => string
      openImage: string
    }
    embeds: {
      alerts: Record<'caution' | 'important' | 'note' | 'tip' | 'warning', string>
      loadEmbed: (label: string) => string
      alwaysAllowEmbed: (label: string) => string
      failedToLoad: (label: string) => string
      holdToZoom: (modifier: string) => string
      embedFrameTitle: (label: string) => string
    }
    uiFallbacks: {
      actionsMenu: string
      loading: string
      moreActions: string
      openFullView: string
      clipboardApiUnavailable: string
    }
  }

  composerExtras: {
    atCompletions: Record<'file' | 'folder' | 'git' | 'image' | 'tool' | 'url', string>
    dialogAddFiles: string
    dialogAddFolders: string
    attachFolderFailed: (path: string) => string
    attachPathFailed: (path: string) => string
    attachItemFailed: (name: string) => string
    readItemFailed: (label: string) => string
    fileFallback: string
    imageFallback: string
    uploadTooLarge: (label: string, maxMb?: number) => string
    browseAllSessions: string
    desktopSlashCommands: Record<string, string>
    slashUnavailable: {
      notInPalette: (cmd: string) => string
      messagingOnly: (cmd: string) => string
      sidebarManaged: (cmd: string) => string
      terminalOnly: (cmd: string) => string
      useModelPicker: (cmd: string) => string
      useSessionPicker: (cmd: string) => string
    }
    skinCompletions: {
      showThemes: string
      cycleTheme: string
      currentSuffix: string
    }
    modelStatusLabels: {
      fast: string
      thinking: string
      preview: string
      latest: string
      noModel: string
    }
    reasoningEffortLabels: Record<'high' | 'low' | 'max' | 'medium' | 'minimal' | 'off' | 'ultra' | 'xhigh', string>
  }

  slashOutputs: {
    systemDefault: string
    wakeTitle: string
    wakeState: (listening: boolean) => string
    wakePhrase: (phrase: string) => string
    wakeProvider: (provider: string) => string
    wakeSurface: (surface: string) => string
    wakeInput: (input: string) => string
    wakeAudioSilent: string
    wakeInputError: (err: string) => string
    wakeHint: (hint: string) => string
    unknownValue: string
    autoValue: string
    notAvailableDesktop: (name: string) => string
    noOutputParen: string
    skillMissingMessage: string
    emptyMessage: string
    busyQueued: string
    busyInterruptFirst: string
    commandNoOutput: (name: string) => string
    warningPrefix: (warning: string, body: string) => string
    invalidDispatchResponse: string
    commandFailed: (name: string, err: string) => string
    errorPrefix: (msg: string) => string
    compressingFor: (topic: string) => string
    compressingContext: string
    compressedMessages: (count: number) => string
    nothingToCompress: string
    wakeUsage: string
    wakeStartFailed: (err: string) => string
    sessionTitleSet: (title: string, queued: boolean) => string
    sessionTitleCleared: string
    petScaleUsage: string
    browserLocalOnly: string
    browserUsage: string
    browserChecking: (url: string) => string
    browserConnected: (url: string) => string
    browserUrlUnavailable: string
    browserNotConnected: string
    browserDisconnected: string
    browserConnectedTitle: string
    browserEndpointLine: (url: string) => string
    browserNextCallHint: string
    noDesktopCommands: string
    steeredQueued: (text: string) => string
    steeredNext: string
    steerRejected: string
    stoppedProcesses: (count: number) => string
    noBackgroundProcesses: string
    savedTranscript: (file: string) => string
    usageSummary: (calls: string, input: string, output: string, total: string) => string
    noBackgroundTasks: string
  }

  rightSidebarExtras: {
    noBridge: string
    loadingTree: string
    unableToRead: (err: string) => string
    readErrorFallback: string
    terminalSelection: (shellName: string, lines: number) => string
    terminalDefaultTitle: string
    agentTerminalTitle: string
    shellFallback: string
    selectionFallback: string
    terminalStartFailed: (err: string) => string
    desktopFsBridgeUnavailable: string
    saveNotAvailable: string
    renameNotAvailable: string
    deleteNotAvailable: string
    localPreview: {
      browserBridgeUnavailable: string
      remoteHtmlLoadFailed: string
      bufferBridgeUnavailable: string
      stageRemoteHtmlFailed: string
    }
  }

  shellExtras: {
    cacheReadSuffix: (formatted: string) => string
    cacheHitBadge: (percent: number) => string
    titlebarAlignTips: Record<'center' | 'left' | 'right', string>
    paletteToggleState: { on: string; off: string }
    cronJobFallback: string
    archiveSkill: {
      title: (name: string) => string
      description: string
      confirm: string
      failed: string
    }
    paneTitles: Record<string, string>
    logsPane: {
      heading: string
      unavailable: (err: string) => string
      empty: string
      noRecentLines: string
      blankLine: string
    }
    chromeContributions: {
      toggleLayoutEditMode: string
      reloadDesktopPlugins: string
      resetLayout: string
      toggleStatusBar: string
      keyboardShortcuts: string
      exportProfile: string
      importProfile: string
      toggleTerminal: string
      toggleLogs: string
      toggleYolo: string
      presets: Record<'default' | 'focus' | 'quad' | 'terminalDeck', string>
    }
    resumeNoSessionId: string
    sessionSources: Record<string, string>
    commitChangelog: {
      whatsNew: string
      fixed: string
      faster: string
      improved: string
      otherImprovements: string
      fallbackItem: string
      fallbackLabel: string
    }
    loadout: {
      truncated: string
      defaultNoun: string
      doesNotLookLike: (noun: string) => string
      tooShort: (noun: string) => string
      versionMismatch: (noun: string, version: number, supported: number) => string
      corrupted: (noun: string) => string
      malformedWithDetail: (noun: string, detail: string) => string
      malformed: (noun: string) => string
    }
    gatewayPillStates: Record<string, string>
    gatewayPillName: string
    examplePlugin: {
      name: string
      statusTip: (gateway: string, events: number) => string
      clicksToast: (count: number) => string
      clickMe: string
      clickedCount: (count: number) => string
      counterResetToast: string
      resetCommand: string
    }
  }

  onboardingExtras: {
    localCustomEndpoint: string
    directApiAccess: (name: string) => string
    providerTitles: Record<string, string>
    defaultReason: string
    defaultManualReason: string
    readyTitle: string
    readyMessage: (provider: string) => string
    gatewayToolLabels: Record<'browser' | 'image_gen' | 'tts' | 'video_gen' | 'web', string>
    listAndJoiner: string
    toolGatewayEnabledTitle: string
    toolGatewayEnabledMessage: (list: string) => string
    cannotResolveProviderWithDetail: (detail: string) => string
    cannotResolveProvider: string
    runtimeNotReadyTitle: string
    runtimeNotReadyMessage: string
    startSignInFailed: (err: string) => string
    signInStatus: (status: string) => string
    pollingFailed: (err: string) => string
    tokenExchangeFailed: string
    cannotReachCliProvider: (name: string, cmd: string) => string
    enterValueFirst: string
    saveFieldFailed: (label: string) => string
    enterEndpointUrlFirst: string
    couldNotReachEndpoint: string
    couldNotReachUrl: (url: string) => string
    noModelsAdvertised: (url: string) => string
    savedButUnreachable: (url: string) => string
    saveLocalEndpointFailed: string
    changeModelFailed: string
    runtimeReadiness: {
      addProviderFirst: string
      credentialsStillFailed: (reason: string) => string
    }
  }

  storeNotices: {
    activity: {
      sessionTask: string
      agentTaskRunning: string
      previewRestart: string
      running: string
      completed: string
      failed: (code: string) => string
    }
    composerStatus: {
      backgroundProcess: string
      stopProcessFailed: string
    }
    maxAttachmentSaveFailed: string
    standingGoalFallback: string
    profileShareFilterName: string
    projects: {
      gatewayNotConnected: string
      profileChangedWhileConnecting: string
    }
    reactions: {
      noActiveSession: string
      gatewayNotConnected: string
      couldNotReact: string
    }
    subagentFallback: string
    updates: {
      bridgeUnavailable: string
      startingUpdate: string
      backendApplied: string
      backendOffline: string
      backendFailed: string
    }
    wakeWord: {
      openMicFailed: string
      gatewayUnavailable: string
      clickToEnable: string
      scopedOtherSurface: string
      ownedByOtherSurface: string
      unavailable: string
      armingInstall: string
    }
    windows: {
      unknownError: string
      openChatWindowFailed: string
      openNewWindowFailed: string
    }
    mcpOAuth: {
      failedStart: string
      missingAuthUrl: string
      failedAuth: string
    }
    voicePlayback: {
      stalled: string
      failed: string
    }
    wakeCapture: {
      audioContextUnavailable: string
      getUserMediaUnavailable: string
    }
    oneshotGatewayDisconnected: string
    identityProviderFallback: string
  }
}
