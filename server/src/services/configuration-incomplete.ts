export const CONFIGURATION_INCOMPLETE_FAILURE_CODE = "configuration_incomplete";
export class ConfigurationIncompleteFailure extends Error {
  code: string = CONFIGURATION_INCOMPLETE_FAILURE_CODE;
  constructor(message: string, public resultJson: Record<string, unknown>, code?: string) {
    super(message);
    if (code) this.code = code;
    this.name = "ConfigurationIncompleteFailure";
  }
}
