@description('Azure region for all resources.')
param location string = resourceGroup().location

@description('Short environment name. Used in resource names.')
@minLength(2)
@maxLength(16)
param environmentName string = 'prod'

@description('Azure Container Registry name. Must be globally unique.')
param containerRegistryName string = toLower(replace('ourowork${environmentName}${uniqueString(subscription().id, resourceGroup().id)}', '-', ''))

@description('Container image for apps/vault-control.')
param vaultControlImage string

@description('Container image for apps/trip-control. Empty skips the trip-control app (it has no image build in Deploy Azure yet).')
param tripControlImage string = ''

@description('Bearer token for trip-control.')
@secure()
param tripControlAdminToken string = ''

@description('Trip ledger storage container name.')
param tripContainerName string = 'trips'

@description('Vaultwarden/Bitwarden server URL used by vault-control.')
param vaultServerUrl string = 'https://vault.ouro.bot'

@description('Bearer token for vault-control.')
@secure()
param vaultControlAdminToken string

@description('Mail domain served by the hosted substrate.')
param mailDomain string = 'ouro.bot'

@description('Mail storage container name.')
param mailContainerName string = 'mailroom'

@description('Data residency location for Azure Communication Services outbound email.')
param outboundEmailDataLocation string = 'United States'

@description('Whether the ACS Communication Services resource should link the custom email domain. Leave false until DNS records are verified.')
param outboundEmailLinkVerifiedDomain bool = false

@description('Whether the ACS custom email domain already exists and should be treated as an existing resource to preserve verification state.')
param outboundEmailDomainExists bool = false

@description('Virtual network address prefix for the Container Apps environment.')
param virtualNetworkAddressPrefix string = '10.42.0.0/16'

@description('Delegated infrastructure subnet prefix for the workload profiles Container Apps environment.')
param infrastructureSubnetPrefix string = '10.42.0.0/27'

@description('Object id of the ouro-mail-worker service principal: the Cloudflare mail Worker signs in to Azure as it.')
param mailWorkerPrincipalId string = 'a44aa89f-d958-4c25-bc40-0121632f9cc7'

@description('Base URL of the ouro-mail Worker. Event Grid posts ACS delivery reports to it.')
param mailWorkerUrl string

var prefix = 'ouro-${environmentName}'
var storageName = toLower(replace('${prefix}${uniqueString(resourceGroup().id)}', '-', ''))
var blobContributorRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe')
var acrPullRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d')
resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: containerRegistryName
  location: location
  sku: {
    name: 'Basic'
  }
  properties: {
    adminUserEnabled: false
    publicNetworkAccess: 'Enabled'
    networkRuleBypassOptions: 'AzureServices'
  }
}

resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: '${prefix}-logs'
  location: location
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: 30
  }
}

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageName
  location: location
  sku: {
    name: 'Standard_LRS'
  }
  kind: 'StorageV2'
  properties: {
    allowBlobPublicAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
  }
}

resource outboundEmailService 'Microsoft.Communication/emailServices@2026-03-18' = {
  name: '${prefix}-email'
  location: 'global'
  properties: {
    dataLocation: outboundEmailDataLocation
  }
}

resource outboundEmailDomain 'Microsoft.Communication/emailServices/domains@2026-03-18' = if (!outboundEmailDomainExists) {
  parent: outboundEmailService
  name: mailDomain
  location: 'global'
  properties: {
    domainManagement: 'CustomerManaged'
    userEngagementTracking: 'Disabled'
  }
}

resource outboundEmailDomainExisting 'Microsoft.Communication/emailServices/domains@2026-03-18' existing = if (outboundEmailDomainExists) {
  parent: outboundEmailService
  name: mailDomain
}

var outboundEmailDomainId = outboundEmailDomainExists ? outboundEmailDomainExisting!.id : outboundEmailDomain!.id
var outboundEmailDomainName = outboundEmailDomainExists ? outboundEmailDomainExisting!.name : outboundEmailDomain!.name
var outboundEmailDomainVerificationRecords = outboundEmailDomainExists
  ? outboundEmailDomainExisting!.properties.verificationRecords
  : outboundEmailDomain!.properties.verificationRecords
var outboundEmailDomainVerificationStates = outboundEmailDomainExists
  ? outboundEmailDomainExisting!.properties.verificationStates
  : outboundEmailDomain!.properties.verificationStates

resource outboundCommunicationService 'Microsoft.Communication/communicationServices@2024-09-01-preview' = {
  name: '${prefix}-communication'
  location: 'global'
  properties: {
    dataLocation: outboundEmailDataLocation
    linkedDomains: outboundEmailLinkVerifiedDomain ? [
      outboundEmailDomainId
    ] : []
  }
}

resource mailContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  name: '${storage.name}/default/${mailContainerName}'
  properties: {
    publicAccess: 'None'
  }
}

resource tripContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  name: '${storage.name}/default/${tripContainerName}'
  properties: {
    publicAccess: 'None'
  }
}

resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: '${prefix}-services-mi'
  location: location
}

resource vnet 'Microsoft.Network/virtualNetworks@2023-11-01' = {
  name: '${prefix}-vnet'
  location: location
  properties: {
    addressSpace: {
      addressPrefixes: [
        virtualNetworkAddressPrefix
      ]
    }
  }
}

resource infrastructureSubnet 'Microsoft.Network/virtualNetworks/subnets@2023-11-01' = {
  parent: vnet
  name: 'container-apps'
  properties: {
    addressPrefix: infrastructureSubnetPrefix
    delegations: [
      {
        name: 'container-apps-environment'
        properties: {
          serviceName: 'Microsoft.App/environments'
        }
      }
    ]
  }
}

resource storageBlobAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storage.id, identity.id, blobContributorRoleId)
  scope: storage
  properties: {
    roleDefinitionId: blobContributorRoleId
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource acrPullAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(registry.id, identity.id, acrPullRoleId)
  scope: registry
  properties: {
    roleDefinitionId: acrPullRoleId
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource environment 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: '${prefix}-cae'
  location: location
  properties: {
    vnetConfiguration: {
      infrastructureSubnetId: infrastructureSubnet.id
      internal: false
    }
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logs.properties.customerId
        sharedKey: logs.listKeys().primarySharedKey
      }
    }
    workloadProfiles: [
      {
        name: 'Consumption'
        workloadProfileType: 'Consumption'
      }
    ]
  }
}

resource vaultControl 'Microsoft.App/containerApps@2024-03-01' = {
  name: '${prefix}-vault-control'
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identity.id}': {}
    }
  }
  properties: {
    environmentId: environment.id
    workloadProfileName: 'Consumption'
    configuration: {
      activeRevisionsMode: 'Single'
      registries: [
        {
          server: registry.properties.loginServer
          identity: identity.id
        }
      ]
      secrets: [
        {
          name: 'vault-control-admin-token'
          value: vaultControlAdminToken
        }
      ]
      ingress: {
        external: true
        transport: 'http'
        targetPort: 8080
        allowInsecure: false
        traffic: [
          {
            latestRevision: true
            weight: 100
          }
        ]
      }
    }
    template: {
      containers: [
        {
          name: 'vault-control'
          image: vaultControlImage
          args: [
            '--vault-server-url'
            vaultServerUrl
            '--admin-token-file'
            '/mnt/secrets/vault-control-admin-token'
            '--allowed-email-domain'
            mailDomain
            '--port'
            '8080'
          ]
          resources: {
            cpu: json('0.25')
            memory: '0.5Gi'
          }
          volumeMounts: [
            {
              volumeName: 'control-secrets'
              mountPath: '/mnt/secrets'
            }
          ]
          probes: [
            {
              type: 'Readiness'
              httpGet: {
                path: '/health'
                port: 8080
              }
              initialDelaySeconds: 5
              periodSeconds: 15
            }
          ]
        }
      ]
      scale: {
        minReplicas: 1
        maxReplicas: 2
      }
      volumes: [
        {
          name: 'control-secrets'
          storageType: 'Secret'
          secrets: [
            {
              secretRef: 'vault-control-admin-token'
              path: 'vault-control-admin-token'
            }
          ]
        }
      ]
    }
  }
  dependsOn: [
    acrPullAccess
  ]
}

resource tripControl 'Microsoft.App/containerApps@2024-03-01' = if (!empty(tripControlImage)) {
  name: '${prefix}-trip-control'
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identity.id}': {}
    }
  }
  properties: {
    environmentId: environment.id
    workloadProfileName: 'Consumption'
    configuration: {
      activeRevisionsMode: 'Single'
      registries: [
        {
          server: registry.properties.loginServer
          identity: identity.id
        }
      ]
      secrets: [
        {
          name: 'trip-control-admin-token'
          value: tripControlAdminToken
        }
      ]
      ingress: {
        external: true
        transport: 'http'
        targetPort: 8080
        allowInsecure: false
        traffic: [
          {
            latestRevision: true
            weight: 100
          }
        ]
      }
    }
    template: {
      containers: [
        {
          name: 'trip-control'
          image: tripControlImage
          args: [
            '--azure-account-url'
            'https://${storage.name}.blob.${az.environment().suffixes.storage}'
            '--azure-managed-identity-client-id'
            identity.properties.clientId
            '--registry-container'
            tripContainerName
            '--admin-token-file'
            '/mnt/secrets/trip-control-admin-token'
            '--port'
            '8080'
          ]
          resources: {
            cpu: json('0.25')
            memory: '0.5Gi'
          }
          volumeMounts: [
            {
              volumeName: 'control-secrets'
              mountPath: '/mnt/secrets'
            }
          ]
          probes: [
            {
              type: 'Readiness'
              httpGet: {
                path: '/health'
                port: 8080
              }
              initialDelaySeconds: 5
              periodSeconds: 15
            }
          ]
        }
      ]
      scale: {
        minReplicas: 1
        maxReplicas: 2
      }
      volumes: [
        {
          name: 'control-secrets'
          storageType: 'Secret'
          secrets: [
            {
              secretRef: 'trip-control-admin-token'
              path: 'trip-control-admin-token'
            }
          ]
        }
      ]
    }
  }
  dependsOn: [
    acrPullAccess
    storageBlobAccess
    tripContainer
  ]
}

module mailWorkerAccess 'mail-worker-access.bicep' = {
  name: 'mail-worker-access'
  // The container's short name: mailContainer.name is its full account/default/mailroom path, which the module's
  // `existing` reference rejects. dependsOn keeps the order that reference used to give.
  dependsOn: [mailContainer]
  params: {
    principalId: mailWorkerPrincipalId
    storageAccountName: storage.name
    mailContainerName: mailContainerName
    emailServiceName: outboundEmailService.name
    emailDomainName: outboundEmailDomainName
  }
}

// ACS posts a delivery report for each message the harness sends; the Worker records it on the outbound record.
resource outboundDeliveryEvents 'Microsoft.EventGrid/eventSubscriptions@2022-06-15' = {
  name: '${prefix}-acs-email-delivery'
  scope: outboundCommunicationService
  properties: {
    destination: {
      endpointType: 'WebHook'
      properties: {
        endpointUrl: '${mailWorkerUrl}/v1/outbound/events/azure-communication-services'
      }
    }
    eventDeliverySchema: 'EventGridSchema'
    filter: {
      includedEventTypes: [
        'Microsoft.Communication.EmailDeliveryReportReceived'
      ]
    }
    retryPolicy: {
      maxDeliveryAttempts: 30
      eventTimeToLiveInMinutes: 1440
    }
  }
}

output containerRegistryName string = registry.name
output containerRegistryLoginServer string = registry.properties.loginServer
output mailStorageAccountUrl string = 'https://${storage.name}.blob.${az.environment().suffixes.storage}'
output vaultControlFqdn string = vaultControl.properties.configuration.ingress.fqdn
output tripControlFqdn string = !empty(tripControlImage) ? tripControl.properties.configuration.ingress.fqdn : ''
output outboundAcsEndpoint string = 'https://${outboundCommunicationService.name}.communication.azure.com'
output outboundCommunicationServiceName string = outboundCommunicationService.name
output outboundEmailServiceName string = outboundEmailService.name
output outboundEmailDomainName string = outboundEmailDomainName
output outboundEmailDomainVerificationRecords object = outboundEmailDomainVerificationRecords
output outboundEmailDomainVerificationStates object = outboundEmailDomainVerificationStates
output outboundDeliveryEventSubscriptionName string = outboundDeliveryEvents.name
