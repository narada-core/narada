# Install Narada Pi 1.11.0-narada.4

Instructions for the installation agent. Run the commands from the directory that contains this file. No Narada or Marici checkout is necessary.

## 1. Check the machine

Use Bash (Git Bash on Windows), Node.js 24, npm and internet access to GitHub and the npm registry. Extract the archive into an empty directory before you start.

```bash
node --version
npm --version
for tool in curl tar sha256sum patch; do command -v "$tool" || exit 1; done
```

Use GNU patch. If a tool is missing, report it before you change the machine. Do not replace the existing `pi` command, change the user's Pi settings, or copy credentials or session files.

## 2. Install and verify

```bash
bash distribution/narada-pi install
```

The installer checks the Pi source archive, applies four patches, installs the locked dependencies and tests the new release. Check for `Loaded 16 Narada extensions.`, five passing SDK tests, two passing display tests and a `Selected` line. If installation fails, stop and report the error. Do not bypass the checks.

```bash
launcher="${NARADA_PI_HOME:-$HOME/.narada-pi}/bin/narada-pi"
"$launcher" releases
"$launcher" --version
```

The selected release name starts with `1.11.0-narada.4-`. The Pi CLI reports the base version `1.11.0`. Both are correct. Report the selected release, launcher path and test results to the operator.

## 3. Start Pi

Give the operator this command for the default installation:

```bash
"$HOME/.narada-pi/bin/narada-pi"
```

The launcher loads the 16 bundled extensions. Do not run `pi install` separately. Do not install `narada-mcp`, `compaction-stats`, `coach-contract` or `rzk-lsp`. If login is necessary, let the operator use `/login`.

## Update or roll back

To update, run the installer from the new archive. To roll back, use `"$launcher" releases` and then `"$launcher" use RELEASE_NAME` with the previous verified release name. Restart Narada Pi. The original `pi` command remains available.
