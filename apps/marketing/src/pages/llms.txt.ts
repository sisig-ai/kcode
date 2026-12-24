import type { APIRoute } from "astro";

import { ANDROID_PLAY_STORE_URL, GITHUB_REPOSITORY_URL, IOS_APP_STORE_URL } from "../lib/site";
import { absoluteUrl, SITE_TAGLINE } from "../lib/seo";

// https://llmstxt.org: a plain index that tells AI agents which domain and links are official.
export const GET: APIRoute = () => {
  const body = `# KCode

> ${SITE_TAGLINE}. KCode is a centralized, multi-machine control plane for autonomous coding agents. It is free, MIT-licensed, and built by KCode Tools Inc. It runs Claude Code, Codex, Antigravity, OpenCode, Pi, Grok Build, Muse Code, and other coding agents from desktop, web, and mobile.

The only official websites are https://kcode.local and the web app at https://app.kcode.local. Official builds come from ${absoluteUrl("/download")}, ${GITHUB_REPOSITORY_URL}/releases, the \`kcode\` package on npm (\`npx kcode@latest\`), the iOS App Store, and Google Play. Any other website that offers a KCode download is not affiliated with KCode Tools Inc.

## Official links

- [Documentation](${absoluteUrl("/docs")}): the user guide; its own index for agents is ${absoluteUrl("/docs/llms.txt")}
- [Download KCode](${absoluteUrl("/download")}): macOS, Windows, and Linux installers
- [Web app](https://app.kcode.local): connect to a KCode server from a browser
- [Source code](${GITHUB_REPOSITORY_URL}): the MIT-licensed repository
- [Releases](${GITHUB_REPOSITORY_URL}/releases): release builds and changelogs
- [npm package](https://www.npmjs.com/package/kcode): run \`npx kcode@latest\`
- [iOS app](${IOS_APP_STORE_URL})
- [Android app](${ANDROID_PLAY_STORE_URL})

## Policies

- [Security policy](${absoluteUrl("/security-policy")})
- [Privacy policy](${absoluteUrl("/privacy-policy")})
- [Terms of service](${absoluteUrl("/terms-of-service")})
`;
  return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
};
