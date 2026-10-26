# Creates the Linear project, milestones, labels, issues and blocking relations from tasks/plan.md.
# Idempotent: reuses an existing project/milestone/label/issue with the same name/title.
# Requires $env:LINEAR_API_KEY. Writes a mapping (task# -> identifier,url) to linear-map.json.
param(
  [string]$PlanPath = "tasks/plan.md",
  [string]$TeamId = "c56d977b-c205-47fe-9e33-8fba7d4080c0",
  [string]$ProjectName = "Lead Hygiene & Verification",
  [string]$RepoUrl = "https://github.com/niihhhall/hygiene-v",
  [string]$MapOut = "linear-map.json",
  [switch]$ParseOnly
)
$ErrorActionPreference = "Stop"
if (-not $env:LINEAR_API_KEY) { throw "LINEAR_API_KEY not set" }

function Gql([string]$query, [hashtable]$vars = @{}) {
  $body = @{ query = $query; variables = $vars } | ConvertTo-Json -Depth 20 -Compress
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($body)
  for ($i = 1; $i -le 4; $i++) {
    try {
      $r = Invoke-RestMethod -Uri https://api.linear.app/graphql -Method Post `
        -Headers @{ Authorization = $env:LINEAR_API_KEY } -ContentType "application/json; charset=utf-8" -Body $bytes
      if ($r.errors) { throw ("GraphQL: " + ($r.errors | ConvertTo-Json -Depth 6 -Compress)) }
      return $r.data
    } catch {
      if ($i -eq 4 -or $_.Exception.Message -like "GraphQL:*") { throw }
      Start-Sleep -Seconds ([math]::Pow(2, $i))
    }
  }
}

# ---------- parse plan ----------
$milestones = [ordered]@{}; $tasks = @(); $current = $null
foreach ($line in Get-Content -Encoding UTF8 $PlanPath) {
  if ($line -match '^## (M\d+): (.+)$') { $current = "$($Matches[1]): $($Matches[2])"; $milestones[$current] = $true; continue }
  if ($current -and $line -match '^\| (\d+) \| (.+?) \| (\w+) \| (\d+) \| (.+?) \| (.+?) \|$') {
    $tasks += [pscustomobject]@{
      Num = [int]$Matches[1]; Title = ($Matches[2] -replace '\*\*', '' -replace '`', ''); RawTitle = $Matches[2]
      Label = $Matches[3]; Est = [int]$Matches[4]
      BlockedBy = @(if ($Matches[5].Trim() -notin @('none', [string][char]0x2014)) { $Matches[5] -split ',\s*' | ForEach-Object { [int]$_ } })
      Acceptance = $Matches[6]; Milestone = $current
    }
  }
}
"Parsed $($tasks.Count) tasks in $($milestones.Count) milestones"
if ($tasks.Count -eq 0) { throw "No tasks parsed" }
if ($ParseOnly) { $tasks | Format-Table Num, Label, Est, @{n='BlockedBy';e={$_.BlockedBy -join ','}}, Milestone, Title -AutoSize | Out-String -Width 220; return }

# ---------- labels ----------
$existing = (Gql 'query { issueLabels(first: 250) { nodes { id name team { id } } } }').issueLabels.nodes
$labelIds = @{}
foreach ($name in (@($tasks.Label) + 'phase-1' | Sort-Object -Unique)) {
  $hit = $existing | Where-Object { $_.name -eq $name -and (-not $_.team -or $_.team.id -eq $TeamId) } | Select-Object -First 1
  if (-not $hit) {
    $hit = (Gql 'mutation($i: IssueLabelCreateInput!) { issueLabelCreate(input: $i) { issueLabel { id name } } }' @{ i = @{ name = $name; teamId = $TeamId } }).issueLabelCreate.issueLabel
    "  + label $name"
  }
  $labelIds[$name] = $hit.id
}

# ---------- project ----------
$proj = (Gql 'query($n: String!) { projects(first: 5, filter: { name: { eq: $n } }) { nodes { id name url } } }' @{ n = $ProjectName }).projects.nodes | Select-Object -First 1
if (-not $proj) {
  $content = @"
Phase 1 of the Markeye lead pipeline: **list hygiene only**: normalize, LinkedIn check (Bright Data), email reconstruction, and email verification through a Bouncer → Emailable → Kickbox → ZeroBounce failover chain. Neon is the source of truth and Airtable is the review dashboard.

ICP scoring is deferred to a later phase. Nothing in this project sends email.

Rollout gates: 10-lead dry run → live calibration on 10 (exhaustive) → pattern report review → remaining leads in learned order.

- Repo: $RepoUrl
- Spec: $RepoUrl/blob/main/docs/PHASE_1_SPEC.md
- Plan: $RepoUrl/blob/main/tasks/plan.md
"@
  $proj = (Gql 'mutation($i: ProjectCreateInput!) { projectCreate(input: $i) { project { id name url } } }' @{ i = @{
    name = $ProjectName; teamIds = @($TeamId); content = $content
    description = "Hygiene-only Phase 1: normalize, LinkedIn check, email reconstruction + verification for 243 leads." } }).projectCreate.project
  "  + project $($proj.url)"
} else { "  = project exists $($proj.url)" }

# ---------- milestones ----------
$msExisting = (Gql 'query($id: String!) { project(id: $id) { projectMilestones { nodes { id name } } } }' @{ id = $proj.id }).project.projectMilestones.nodes
$msIds = @{}; $order = 0
foreach ($ms in $milestones.Keys) {
  $order++
  $hit = $msExisting | Where-Object name -eq $ms | Select-Object -First 1
  if (-not $hit) {
    $hit = (Gql 'mutation($i: ProjectMilestoneCreateInput!) { projectMilestoneCreate(input: $i) { projectMilestone { id name } } }' @{ i = @{ projectId = $proj.id; name = $ms; sortOrder = $order } }).projectMilestoneCreate.projectMilestone
    "  + milestone $ms"
  }
  $msIds[$ms] = $hit.id
}

# ---------- issues ----------
$states = (Gql 'query($id: String!) { team(id: $id) { states { nodes { id name } } } }' @{ id = $TeamId }).team.states.nodes
$todo = ($states | Where-Object name -eq 'Todo').id; $backlog = ($states | Where-Object name -eq 'Backlog').id
$issExisting = (Gql 'query($id: String!) { project(id: $id) { issues(first: 250) { nodes { id identifier title url } } } }' @{ id = $proj.id }).project.issues.nodes
$map = @{}
foreach ($t in $tasks) {
  $title = $t.Title
  $hit = $issExisting | Where-Object title -eq $title | Select-Object -First 1
  if (-not $hit) {
    $priority = if ($t.Title -like 'Gate:*' -or $t.Milestone -like 'M1*') { 2 } elseif ($t.Num -eq 16) { 4 } else { 3 }
    $blockedTxt = if ($t.BlockedBy.Count) { ($t.BlockedBy | ForEach-Object { "#$_" }) -join ', ' } else { 'none' }
    $desc = @"
**Acceptance criteria**
- $($t.Acceptance -replace '; ', "`n- ")

**Plan task:** #$($t.Num) · **Estimate:** $($t.Est) pt · **Blocked by plan tasks:** $blockedTxt

**References:** [Spec]($RepoUrl/blob/main/docs/PHASE_1_SPEC.md) · [Plan]($RepoUrl/blob/main/tasks/plan.md) · [Constraints]($RepoUrl/blob/main/docs/CONSTRAINTS.md)
"@
    $issueInput = @{ teamId = $TeamId; projectId = $proj.id; projectMilestoneId = $msIds[$t.Milestone]; title = $title
      description = $desc; priority = $priority; labelIds = @($labelIds[$t.Label], $labelIds['phase-1'])
      stateId = $(if ($t.Milestone -like 'M1*') { $todo } else { $backlog }) }
    $hit = (Gql 'mutation($i: IssueCreateInput!) { issueCreate(input: $i) { issue { id identifier title url } } }' @{ i = $issueInput }).issueCreate.issue
    "  + $($hit.identifier) #$($t.Num) $title"
  }
  $map[$t.Num] = $hit
}

# ---------- blocking relations ----------
$relCount = 0
foreach ($t in $tasks) {
  $blocked = $map[$t.Num]
  $have = (Gql 'query($id: String!) { issue(id: $id) { inverseRelations { nodes { type issue { id } } } } }' @{ id = $blocked.id }).issue.inverseRelations.nodes
  foreach ($b in $t.BlockedBy) {
    $blocker = $map[$b]
    if ($have | Where-Object { $_.type -eq 'blocks' -and $_.issue.id -eq $blocker.id }) { continue }
    Gql 'mutation($i: IssueRelationCreateInput!) { issueRelationCreate(input: $i) { success } }' @{ i = @{ issueId = $blocker.id; relatedIssueId = $blocked.id; type = 'blocks' } } | Out-Null
    $relCount++
  }
}
"  + $relCount blocking relations"

$map.GetEnumerator() | Sort-Object Name | ForEach-Object { [pscustomobject]@{ num = $_.Name; identifier = $_.Value.identifier; url = $_.Value.url } } |
  ConvertTo-Json | Set-Content -Encoding UTF8 $MapOut
"Project: $($proj.url)"
