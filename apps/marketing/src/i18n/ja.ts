import type { Messages } from "./en";

export const ja: Messages = {
  layout: {
    defaultTitle: "KCode",
    defaultDescription:
      "KCode はあなたのエージェンティックOS：デスクトップ、Web、モバイルで、すべてのマシンのコーディングエージェントをまとめるひとつの制御プレーン。",
    socialImageAlt:
      "KCode：あなたのエージェンティックOS。すべてのマシンで、すべてのエージェントをまとめるひとつの制御プレーン。",
    homeLabel: "KCode ホーム",
    docs: "ドキュメント",
    webApp: "Webアプリ",
    download: "ダウンロード",
    starsLabel: "GitHub で KCode にスターを付ける（{stars} スター）",
    githubStars: "GitHub スター {stars}",
    language: "言語",
    mitLicensed: "MIT ライセンス",
    iosApp: "iOS アプリ",
    androidApp: "Android アプリ",
    terms: "利用規約",
    privacy: "プライバシー",
    security: "セキュリティ",
  },
  home: {
    title: "KCode | あなたのエージェンティックOS",
    description:
      "KCode はあなたのエージェンティックOS：デスクトップ、Web、モバイルで、すべてのマシンのコーディングエージェントをまとめるひとつの制御プレーン。",
    heroTitle: ["あなたの", "エージェンティックOS。"],
    heroSub:
      "Claude Code、Codex、Antigravity、OpenCode、Pi などを、お使いのすべてのマシンにまたがるひとつの制御プレーンから実行。Maestro がエージェント群を束ね、Suites が長期にわたる目標を担い、出典を引用する Wiki がエージェントの学びを蓄えます。",
    downloadForMac: "macOS 版をダウンロード",
    downloadForWindows: "Windows 版をダウンロード",
    downloadForLinux: "Linux 版をダウンロード",
    downloadForIos: "iOS 版をダウンロード",
    downloadForAndroid: "Android 版をダウンロード",
    sourceLink: "コードを盗もう（合法的に）",
    alsoOnPhone: "スマホでも使えます：",
    screenshotAlt:
      "サイドバーに Suites とプロジェクト、コーディングのスレッドとその diff を表示する KCode",
    endorsementsTitle: "{users}人以上の開発者たちが「悪くない」と言っています",
    endorsementsSub: "温かいツイートまでいただいています。",
    endorsementsLabel: "開発者の声",
    readPost: "X で {handle} の投稿を読む",
    harnessTitle: "サブスクは持ち込みで",
    harnessBody:
      "KCode はトークンの上乗せ販売を行いません。すでにお持ちの認証情報で、Claude Code、Codex、Antigravity、OpenCode、Grok Build、Muse Code をつなぐだけ。KCode は制御プレーンのみを提供。プランは今のままで。",
    googleSignIn: "Google でサインイン",
    harnessPoints: [
      "キーの再販なし。使用量の上限なし。",
      "スレッドの途中でモデルを切り替え。",
      "対応エージェントは毎週追加。",
    ],
    gitVisualLabel:
      "KCode の Git ワークフローの図：diff を確認し、変更をコミットしてプッシュし、プルリクエストを作成する。",
    prReady: "準備完了",
    prCommits: "3 コミット",
    viewDiff: "diff を表示",
    openPullRequest: "プルリクエストを作成",
    commitPush: "コミット＆プッシュ",
    gitTitle: "ボタンひとつでコミット、プッシュ、PR 作成。",
    gitBody:
      "エージェントのスレッドはそれぞれ専用のブランチに書き込みます。仕上がったら、ボタンひとつで GitHub に PR を作成。タイトル、本文、変更履歴も自動で生成されます。ターミナルでの面倒な操作は不要です。",
    gitPoints: [
      "PR のタイトルと本文を自動生成",
      "プッシュ前にインラインで diff をレビュー",
      "ドラフト PR、スタック PR、PR の修正",
      "既存の GitHub 認証をそのまま利用",
    ],
    openTitle: "気に入らなければ、フォークすればいい。",
    openPoints: [
      { lead: "UI を変える。", rest: "あらゆる画面を好みのスタイルに。" },
      { lead: "エージェントを追加する。", rest: "独自のツール、モデル、フローを組み込めます。" },
      {
        lead: "自分のビルドを出す。",
        rest: "セルフホストも、自分のアプリとして配布するのも自由です。",
      },
    ],
    stars: "{stars} スター",
    forkOnGithub: "GitHub でフォーク",
    browseSource: "ソースを見る",
    ctaTitle: "あなたのエージェントに、ターミナルよりふさわしい場所を。",
    ctaSub:
      "KCode は無料、オープンソースで、高速です。インストールしたら、お使いのハーネスをつなぐだけ。すぐに仕事に取り掛かれます。",
    otherPlatforms: "ほかのプラットフォーム",
  },
  download: {
    title: "KCode をダウンロード（macOS、Windows、Linux）| KCode",
    description:
      "公式の KCode デスクトップアプリ（macOS、Windows、Linux）や、iOS・Android アプリをダウンロードできます。公式のダウンロードサイトは kcode.local だけです。",
    breadcrumb: "ダウンロード",
    heading: "KCode をダウンロード",
    channelLabel: "リリースチャンネル",
    stable: "安定版",
    nightly: "Nightly",
    intelNote: "Intel Mac をお使いですか？　{link}。",
    intelLink: "x64 版をダウンロード",
    linuxNote:
      "アプリ内で更新するには、.deb をインストールするか、AppImage を直接実行してください。展開したコピーはアプリ内で更新できません。",
    mobile: "モバイル",
    iphoneIpad: "iPhone と iPad",
    terminal: "ターミナル",
    tryOnce: "インストールせずに試すなら：",
    allBuilds: "すべてのビルド：{link}",
    releasesPage: "GitHub のリリースページ",
    builtAgo: "{age}にビルド",
    releasesFallback: "リリース",
  },
};
