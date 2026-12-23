export * from "@kcode/shared/advertisedEndpoint";

const basePathOf = (url: URL): string => url.pathname.replace(/\/+$/, "");

const isAbsoluteUrl = (value: string) => /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(value);

export const resolveEnvironmentUrl = (httpBaseUrl: string, relativeUrl: string): string => {
  const base = new URL(httpBaseUrl);
  const basePath = basePathOf(base);
  if (isAbsoluteUrl(relativeUrl) || relativeUrl.startsWith("//")) {
    return new URL(relativeUrl, base).toString();
  }
  if (relativeUrl.startsWith("/")) {
    const url = new URL(relativeUrl, `${base.protocol}//${base.host}`);
    url.pathname = `${basePath}${url.pathname}`;
    return url.toString();
  }
  const directory = new URL(base.toString());
  if (!directory.pathname.endsWith("/")) directory.pathname = `${directory.pathname}/`;
  return new URL(relativeUrl, directory).toString();
};

export const environmentEndpointUrl = (httpBaseUrl: string, pathname: string): string => {
  const url = new URL(resolveEnvironmentUrl(httpBaseUrl, pathname));
  url.search = "";
  url.hash = "";
  return url.toString();
};
