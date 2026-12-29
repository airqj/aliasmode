import { setRuyipagePublicHost } from "./port-forwarder.ts";

export function cliFlagValue(args: string[], name: string): string | undefined {
  const idx = args.indexOf(`--${name}`);
  const value = idx !== -1 ? args[idx + 1]?.trim() : undefined;
  return value && !value.startsWith("--") ? value : undefined;
}

export function dashboardHostname(args: string[], allowLan: boolean): string {
  if (!allowLan) return "127.0.0.1";
  return cliFlagValue(args, "host") ?? (process.env.ALIASMODE_HOST?.trim() || "127.0.0.1");
}

export function automationApiHostname(args: string[]): string {
  return cliFlagValue(args, "host") ?? (process.env.ALIASMODE_HOST?.trim() || "0.0.0.0");
}

export function configureRuyipagePublicHost(args: string[]): void {
  setRuyipagePublicHost(cliFlagValue(args, "public-host") ?? process.env.ALIASMODE_PUBLIC_HOST);
}
