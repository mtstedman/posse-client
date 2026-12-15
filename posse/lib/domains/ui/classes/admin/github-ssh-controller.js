import { ADMIN_GITHUB_SSH_ROW_KEY } from "../../../../catalog/admin-settings.js";
import { inspectGitHubSsh } from "../../../git/functions/github-ssh-setup.js";

export class GitHubSshController {
  constructor({ projectDir, render, inspect = inspectGitHubSsh }) {
    this.projectDir = projectDir;
    this.render = render;
    this.inspect = inspect;
    this.action = null;
    this.prompting = false;
    this.busy = false;
    this.message = "";
  }

  get row() {
    return {
      setting_key: ADMIN_GITHUB_SSH_ROW_KEY,
      label: "GitHub SSH key",
      setting_value: this.busy ? "Checking…" : this.action?.value || "Check access",
      description: this.message || this.action?.description || "Check SSH access for this repository in interactive Admin.",
      source: "action",
    };
  }

  async refresh(message = "") {
    if (this.busy || this.prompting) return;
    this.busy = true;
    this.message = message;
    this.render();
    try {
      this.action = await this.inspect(this.projectDir, { log: (line) => { this.warning = line; } });
    } catch {
      this.action = null;
      this.message = "Could not check SSH access. Press Enter to retry.";
    } finally {
      this.busy = false;
      this.render();
    }
  }

  select() {
    if (this.busy) return;
    if (!this.action?.apply) {
      if (!this.action?.readOnly) return this.refresh();
      return;
    }
    this.prompting = true;
    this.render();
  }

  async answer(yes) {
    if (!this.prompting) return;
    this.prompting = false;
    if (!yes) return this.render();
    this.busy = true;
    this.warning = "";
    this.message = "Updating GitHub SSH access…";
    this.render();
    try {
      this.message = await this.action.apply();
    } catch {
      this.message = this.warning || "SSH update failed. Check GitHub permissions and local configuration. Press Enter to recheck.";
      this.action = null;
    } finally {
      this.busy = false;
    }
    if (this.action) await this.refresh(this.message);
    else this.render();
  }
}
