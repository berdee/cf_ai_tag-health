import type { Check } from "./types";

/**
 * CN-2: the Consent Mode default is set before the Google tag is configured
 * (order of gtag commands in the dataLayer, no-consent run).
 */
export const cn2: Check = (ev) => {
  const dl = ev.runs.noConsent.dataLayer;
  const firstConfig = dl.findIndex((e) => e.command === "config" || e.command === "event");
  if (firstConfig < 0) return { id: "CN-2", ran: false, skippedReason: "No Google tag config in the dataLayer", findings: [] };
  const consentDefault = dl.findIndex((e) => e.command === "consent" && e.args[0] === "default");
  if (consentDefault >= 0 && consentDefault < firstConfig) return { id: "CN-2", ran: true, findings: [] };

  const timeline = dl.slice(0, 10).map((e, i) => ({ order: i + 1, t: e.t, command: e.command, arg: typeof e.args[0] === "string" ? e.args[0] : null }));
  return {
    id: "CN-2",
    ran: true,
    findings: [
      {
        id: "CN-2",
        subject: "",
        severity: "high",
        title: consentDefault < 0 ? "No Consent Mode default is set" : "Consent default runs after the Google tag config",
        expected: "gtag('consent', 'default', …) runs before the first gtag('config') / event",
        actual:
          consentDefault < 0
            ? "No consent default in the dataLayer; Google tags start without consent state"
            : `consent default is command #${consentDefault + 1}, after config at #${firstConfig + 1}`,
        evidence: { timeline }
      }
    ]
  };
};
