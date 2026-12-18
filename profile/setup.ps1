# Creates the "Analytics" VS Code profile with the extensions Data Combine works with.
# Usage: powershell -ExecutionPolicy Bypass -File .\setup.ps1 -Vsix path\to\data-combine.vsix
param([Parameter(Mandatory = $true)][string]$Vsix)
code --profile Analytics `
  --install-extension anthropic.claude-code `
  --install-extension ms-python.python `
  --install-extension ms-toolsai.jupyter `
  --install-extension ms-toolsai.datawrangler `
  --install-extension $Vsix
Write-Host "Done. Paste profile/settings.json into the profile's user settings, then: code --profile Analytics <folder>"
