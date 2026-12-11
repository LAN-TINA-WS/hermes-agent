import { isBundledLocale, useI18n } from '@/i18n'
import type { BundledLocale } from '@/i18n/types'

interface AgentDirectoryCopy {
  addSection: string
  allAgentsTitle: string
  createAgent: string
  importAgent: string
  openInSettings: string
  sectionDialog: {
    create: string
    helper: string
    name: string
    title: string
  }
  sharedAccountsDescription: string
  sharedAccountsTitle: string
  yourAgentsTitle: string
}

const COPY: Record<BundledLocale, AgentDirectoryCopy> = {
  en: {
    addSection: 'Add section',
    importAgent: 'Import agent from file…',
    createAgent: 'Create agent',
    yourAgentsTitle: 'Your agents',
    allAgentsTitle: 'All agents',
    sharedAccountsTitle: 'AI accounts & keys',
    sharedAccountsDescription: 'Shared by all your agents. Managed in Settings.',
    openInSettings: 'Open in Settings',
    sectionDialog: {
      title: 'Add section',
      name: 'Section name',
      create: 'Create section',
      helper:
        "Organize agents under a heading, like Clients. After you create it, use an agent's menu to move it here."
    }
  },
  fr: {
    addSection: 'Ajouter une section',
    importAgent: 'Importer un agent depuis un fichier…',
    createAgent: 'Créer un agent',
    yourAgentsTitle: 'Vos agents',
    allAgentsTitle: 'Tous les agents',
    sharedAccountsTitle: 'Comptes et clés IA',
    sharedAccountsDescription: 'Partagés par tous vos agents. Gérés dans les Paramètres.',
    openInSettings: 'Ouvrir dans les Paramètres',
    sectionDialog: {
      title: 'Ajouter une section',
      name: 'Nom de la section',
      create: 'Créer la section',
      helper:
        'Organisez les agents sous un titre, comme Clients. Une fois la section créée, utilisez le menu d’un agent pour l’y déplacer.'
    }
  },
  de: {
    addSection: 'Abschnitt hinzufügen',
    importAgent: 'Agent aus Datei importieren…',
    createAgent: 'Agent erstellen',
    yourAgentsTitle: 'Deine Agenten',
    allAgentsTitle: 'Alle Agenten',
    sharedAccountsTitle: 'KI-Konten & Schlüssel',
    sharedAccountsDescription: 'Von allen Agenten gemeinsam genutzt. In den Einstellungen verwaltet.',
    openInSettings: 'In Einstellungen öffnen',
    sectionDialog: {
      title: 'Abschnitt hinzufügen',
      name: 'Name des Abschnitts',
      create: 'Abschnitt erstellen',
      helper:
        'Ordne Agenten unter einer Überschrift wie Kunden an. Nachdem du den Abschnitt erstellt hast, kannst du einen Agenten über sein Menü hierher verschieben.'
    }
  },
  es: {
    addSection: 'Añadir sección',
    importAgent: 'Importar agente desde archivo…',
    createAgent: 'Crear agente',
    yourAgentsTitle: 'Tus agentes',
    allAgentsTitle: 'Todos los agentes',
    sharedAccountsTitle: 'Cuentas y claves de IA',
    sharedAccountsDescription: 'Compartidas por todos tus agentes. Gestionadas en Ajustes.',
    openInSettings: 'Abrir en Ajustes',
    sectionDialog: {
      title: 'Añadir sección',
      name: 'Nombre de la sección',
      create: 'Crear sección',
      helper:
        'Organiza agentes bajo un encabezado, como Clientes. Después de crearla, usa el menú de un agente para moverlo aquí.'
    }
  },
  ja: {
    addSection: 'セクションを追加',
    importAgent: 'ファイルからエージェントを読み込む…',
    createAgent: 'エージェントを作成',
    yourAgentsTitle: 'エージェント一覧',
    allAgentsTitle: 'すべてのエージェント',
    sharedAccountsTitle: 'AI アカウントとキー',
    sharedAccountsDescription: 'すべてのエージェントで共有され、設定で管理されます。',
    openInSettings: '設定で開く',
    sectionDialog: {
      title: 'セクションを追加',
      name: 'セクション名',
      create: 'セクションを作成',
      helper:
        '「クライアント」のような見出しの下にエージェントを整理します。作成後は、エージェントのメニューからここへ移動できます。'
    }
  },
  zh: {
    addSection: '添加分区',
    importAgent: '从文件导入智能体…',
    createAgent: '创建智能体',
    yourAgentsTitle: '你的智能体',
    allAgentsTitle: '全部智能体',
    sharedAccountsTitle: 'AI 账户与密钥',
    sharedAccountsDescription: '由所有智能体共享，在设置中统一管理。',
    openInSettings: '在设置中打开',
    sectionDialog: {
      title: '添加分区',
      name: '分区名称',
      create: '创建分区',
      helper: '在“客户”这样的标题下整理智能体。创建后，使用智能体的菜单将其移到这里。'
    }
  },
  'zh-hant': {
    addSection: '新增分區',
    importAgent: '從檔案匯入智慧體…',
    createAgent: '建立智慧體',
    yourAgentsTitle: '你的智慧體',
    allAgentsTitle: '全部智慧體',
    sharedAccountsTitle: 'AI 帳戶與金鑰',
    sharedAccountsDescription: '由所有智慧體共享，在設定中統一管理。',
    openInSettings: '在設定中開啟',
    sectionDialog: {
      title: '新增分區',
      name: '分區名稱',
      create: '建立分區',
      helper: '在「客戶」這樣的標題下整理智慧體。建立後，使用智慧體的選單將其移到這裡。'
    }
  },
  ru: {
    addSection: 'Добавить раздел',
    importAgent: 'Импортировать агента из файла…',
    createAgent: 'Создать агента',
    yourAgentsTitle: 'Ваши агенты',
    allAgentsTitle: 'Все агенты',
    sharedAccountsTitle: 'Аккаунты и ключи ИИ',
    sharedAccountsDescription: 'Общие для всех агентов. Управляются в настройках.',
    openInSettings: 'Открыть в настройках',
    sectionDialog: {
      title: 'Добавить раздел',
      name: 'Название раздела',
      create: 'Создать раздел',
      helper:
        'Соберите агентов под заголовком, например «Клиенты». После создания используйте меню агента, чтобы переместить его сюда.'
    }
  },
  ar: {
    addSection: 'إضافة قسم',
    importAgent: 'استيراد وكيل من ملف…',
    createAgent: 'إنشاء وكيل',
    yourAgentsTitle: 'وكلاؤك',
    allAgentsTitle: 'جميع الوكلاء',
    sharedAccountsTitle: 'حسابات ومفاتيح الذكاء الاصطناعي',
    sharedAccountsDescription: 'مشتركة بين جميع وكلائك وتُدار من الإعدادات.',
    openInSettings: 'فتح في الإعدادات',
    sectionDialog: {
      title: 'إضافة قسم',
      name: 'اسم القسم',
      create: 'إنشاء قسم',
      helper: 'نظّم الوكلاء تحت عنوان مثل العملاء. بعد إنشائه، استخدم قائمة الوكيل لنقله إلى هنا.'
    }
  }
}

export const agentDirectoryCopy = (locale: string) => (isBundledLocale(locale) ? COPY[locale] : COPY.en)

export function useAgentDirectoryCopy() {
  const { locale } = useI18n()

  return agentDirectoryCopy(locale)
}
