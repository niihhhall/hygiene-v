# Moves Linear issues to a workflow state and optionally adds a comment.
# Usage: ./scripts/linear-status.ps1 -State "In Progress" -Issues MARKEYE-36,MARKEYE-37 [-Comment "..."]
# Requires $env:LINEAR_API_KEY.
param(
  [Parameter(Mandatory)] [string]$State,
  [Parameter(Mandatory)] [string[]]$Issues,
  [string]$Comment,
  [string]$TeamId = "c56d977b-c205-47fe-9e33-8fba7d4080c0"
)
$ErrorActionPreference = "Stop"
if (-not $env:LINEAR_API_KEY) { throw "LINEAR_API_KEY not set" }

function Gql([string]$query, [hashtable]$vars = @{}) {
  $body = [System.Text.Encoding]::UTF8.GetBytes((@{ query = $query; variables = $vars } | ConvertTo-Json -Depth 10 -Compress))
  $r = Invoke-RestMethod -Uri https://api.linear.app/graphql -Method Post -Headers @{ Authorization = $env:LINEAR_API_KEY } `
    -ContentType "application/json; charset=utf-8" -Body $body
  if ($r.errors) { throw ("GraphQL: " + ($r.errors | ConvertTo-Json -Depth 6 -Compress)) }
  $r.data
}

$stateId = ((Gql 'query($id: String!) { team(id: $id) { states { nodes { id name } } } }' @{ id = $TeamId }).team.states.nodes |
  Where-Object name -eq $State).id
if (-not $stateId) { throw "Unknown state '$State'" }

foreach ($key in ($Issues | ForEach-Object { $_ -split ',' } | Where-Object { $_ })) {
  $issue = (Gql 'query($id: String!) { issue(id: $id) { id identifier } }' @{ id = $key.Trim() }).issue
  Gql 'mutation($id: String!, $s: String!) { issueUpdate(id: $id, input: { stateId: $s }) { success } }' @{ id = $issue.id; s = $stateId } | Out-Null
  if ($Comment) {
    Gql 'mutation($i: CommentCreateInput!) { commentCreate(input: $i) { success } }' @{ i = @{ issueId = $issue.id; body = $Comment } } | Out-Null
  }
  "$($issue.identifier) -> $State"
}
