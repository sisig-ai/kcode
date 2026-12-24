// Polish. Same shape as `en` (see `Messages`). `{name}` placeholders survive translation.
import type { Messages } from "./en";

export const pl: Messages = {
  layout: {
    defaultTitle: "KCode",
    defaultDescription:
      "KCode to Twój agentowy system operacyjny: jedna płaszczyzna sterowania dla agentów kodujących na wszystkich Twoich komputerach, w aplikacji desktopowej, w przeglądarce i na telefonie.",
    socialImageAlt:
      "KCode: Twój agentowy system operacyjny. Jedna płaszczyzna sterowania dla każdego agenta, na każdym komputerze.",
    homeLabel: "Strona główna KCode",
    docs: "Dokumentacja",
    webApp: "Wersja webowa",
    download: "Pobierz",
    starsLabel: "Oznacz KCode gwiazdką na GitHubie, {stars} gwiazdek",
    githubStars: "{stars} gwiazdek na GitHubie",
    language: "Język",
    mitLicensed: "Licencja MIT",
    iosApp: "Aplikacja na iOS",
    androidApp: "Aplikacja na Androida",
    terms: "Warunki",
    privacy: "Prywatność",
    security: "Bezpieczeństwo",
  },
  home: {
    title: "KCode | Twój agentowy system operacyjny",
    description:
      "KCode to Twój agentowy system operacyjny: jedna płaszczyzna sterowania dla agentów kodujących na wszystkich Twoich komputerach, w aplikacji desktopowej, w przeglądarce i na telefonie.",
    heroTitle: ["Twój agentowy", "system operacyjny."],
    heroSub:
      "Uruchamiaj Claude Code, Codex, Antigravity, OpenCode, Pi i innych agentów z jednej płaszczyzny sterowania na wszystkich swoich komputerach. Maestro koordynuje Twoich agentów, Suites realizują długoterminowe cele, a wiki z cytowanymi źródłami przechowuje to, czego się uczą.",
    downloadForMac: "Pobierz na macOS",
    downloadForWindows: "Pobierz na Windows",
    downloadForLinux: "Pobierz na Linuksa",
    downloadForIos: "Pobierz na iOS",
    downloadForAndroid: "Pobierz na Androida",
    sourceLink: "Ukradnij nasz kod (legalnie)",
    alsoOnPhone: "Dostępne też na telefonie:",
    screenshotAlt: "KCode z Suites i projektami na pasku bocznym, wątkiem kodowania i jego diffem",
    endorsementsTitle: "Tolerowany przez ponad {users} programistów",
    endorsementsSub: "Niektórzy nawet tweetowali o tym.",
    endorsementsLabel: "Opinie programistów",
    readPost: "Przeczytaj post {handle} na X",
    harnessTitle: "Przynieś własną subskrypcję",
    harnessBody:
      "KCode nie odsprzedaje tokenów. Podłącz Claude Code, Codex, Antigravity, OpenCode, Grok Build lub Muse Code z danymi uwierzytelniającymi, które już masz. My nimi orkiestrujemy, a Ty zachowujesz swój plan.",
    googleSignIn: "Logowanie Google",
    harnessPoints: [
      "Bez odsprzedaży kluczy. Bez limitów.",
      "Zmieniaj modele w trakcie wątku.",
      "Kolejne harnessy wypuszczamy co tydzień.",
    ],
    gitVisualLabel:
      "Ilustracja przepływu Git w KCode: przegląd diffa, commit i push zmian oraz otwarcie pull requesta.",
    prReady: "Gotowy",
    prCommits: "3 commity",
    viewDiff: "Zobacz diff",
    openPullRequest: "Otwórz pull request",
    commitPush: "Commit i push",
    gitTitle: "Jeden przycisk: commit, push i PR.",
    gitBody:
      "Każdy wątek agenta pisze na własnej gałęzi. Gdy wszystko wygląda dobrze, jeden przycisk otwiera PR na GitHubie z wygenerowanym tytułem, opisem i listą zmian. Bez tańczenia w terminalu.",
    gitPoints: [
      "Automatycznie generowane tytuły i opisy PR",
      "Przegląd diffa przed pushem",
      "Draft PR, stack PR, amend PR",
      "Działa z Twoim istniejącym logowaniem do GitHuba",
    ],
    openTitle: "Nie podoba Ci się coś? Sforkuj to.",
    openPoints: [
      { lead: "Zmień interfejs.", rest: "Przystosuj każdy ekran do własnego gustu." },
      { lead: "Dodaj agenta.", rest: "Podłącz własne narzędzia, modele i przepływy." },
      {
        lead: "Wydaj własną wersję.",
        rest: "Hostuj samodzielnie albo dystrybuuj jako swój produkt.",
      },
    ],
    stars: "{stars} gwiazdek",
    forkOnGithub: "Forkuj na GitHubie",
    browseSource: "Przeglądaj kod źródłowy",
    ctaTitle: "Twoi agenci zasługują na coś lepszego niż terminal.",
    ctaSub:
      "KCode jest darmowy, open source i szybki. Zainstaluj go, podłącz harness, za który już płacisz, i pozwól agentom zabrać się do pracy.",
    otherPlatforms: "Inne platformy",
  },
  download: {
    title: "Pobierz KCode na macOS, Windows i Linux | KCode",
    description:
      "Pobierz oficjalną aplikację desktopową KCode na macOS, Windows lub Linux albo pobierz aplikacje na iOS i Androida. kcode.local to jedyna oficjalna strona pobierania.",
    breadcrumb: "Pobierz",
    heading: "Pobierz KCode",
    channelLabel: "Kanał wydań",
    stable: "Stabilna",
    nightly: "Nightly",
    intelNote: "Masz Maca z Intelem? {link}.",
    intelLink: "Pobierz wersję x64",
    linuxNote:
      "Aby korzystać z aktualizacji w aplikacji, zainstaluj pakiet .deb lub uruchom plik AppImage bezpośrednio. Rozpakowane kopie nie mogą się same aktualizować.",
    mobile: "Mobile",
    iphoneIpad: "iPhone i iPad",
    terminal: "Terminal",
    tryOnce: "Albo wypróbuj bez instalacji:",
    allBuilds: "Wszystkie wersje znajdziesz na: {link}",
    releasesPage: "stronie wydań na GitHubie",
    builtAgo: "Zbudowano {age}",
    releasesFallback: "Wydania",
  },
};
