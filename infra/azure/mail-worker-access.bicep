// What the Cloudflare mail Worker may touch in Azure: read and write blobs in the mail container (the registry and
// encrypted mail), and manage the ACS email domain's sender usernames. main.bicep deploys this as a module; it also
// deploys on its own, which is how it was first applied (docs/operations.md).

@description('Object id of the ouro-mail-worker service principal (az ad sp show --id <app id> --query id).')
param principalId string

@description('Storage account that holds the mail container.')
param storageAccountName string

@description('Mail container name.')
param mailContainerName string = 'mailroom'

@description('ACS email service name.')
param emailServiceName string

@description('ACS custom email domain.')
param emailDomainName string = 'ouro.bot'

var blobContributorRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe')
var contributorRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'b24988ac-6180-42a0-ab88-20f7382dd24c')

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' existing = {
  name: storageAccountName
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' existing = {
  parent: storage
  name: 'default'
}

resource mailContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' existing = {
  parent: blobService
  name: mailContainerName
}

resource emailService 'Microsoft.Communication/emailServices@2026-03-18' existing = {
  name: emailServiceName
}

resource emailDomain 'Microsoft.Communication/emailServices/domains@2026-03-18' existing = {
  parent: emailService
  name: emailDomainName
}

resource mailBlobAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(mailContainer.id, principalId, blobContributorRoleId)
  scope: mailContainer
  properties: {
    roleDefinitionId: blobContributorRoleId
    principalId: principalId
    principalType: 'ServicePrincipal'
  }
}

resource senderUsernameAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(emailDomain.id, principalId, contributorRoleId)
  scope: emailDomain
  properties: {
    roleDefinitionId: contributorRoleId
    principalId: principalId
    principalType: 'ServicePrincipal'
  }
}
