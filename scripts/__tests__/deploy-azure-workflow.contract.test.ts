import * as fs from "node:fs"
import * as path from "node:path"
import { describe, expect, it } from "vitest"

function readFile(relativePath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relativePath), "utf-8")
}

describe("Deploy Azure workflow outbound mail contract", () => {
  it("keeps outbound ACS email resources and Event Grid delivery reports in the deployable Azure shape", () => {
    const workflow = readFile(".github/workflows/deploy-azure.yml")
    const bicep = readFile("infra/azure/main.bicep")
    const operations = readFile("docs/operations.md")

    expect(workflow).toContain("az provider register --namespace \"$namespace\" --wait")
    expect(workflow).toContain("az provider show --namespace \"$namespace\" --query registrationState -o tsv")
    expect(workflow).toContain("ensure_provider Microsoft.Communication")
    expect(workflow).toContain("ensure_provider Microsoft.EventGrid")
    expect(workflow).toContain("current_state")
    expect(workflow).toContain("if [[ \"$current_state\" != \"Registered\" ]]")
    expect(workflow).toContain("register_requested")

    expect(bicep).toContain("Microsoft.Communication/emailServices@2026-03-18")
    expect(bicep).toContain("Microsoft.Communication/emailServices/domains@2026-03-18")
    expect(bicep).toContain("Microsoft.Communication/communicationServices@2024-09-01-preview")
    expect(bicep).toContain("param outboundEmailDomainExists bool = false")
    expect(bicep).toContain("outboundEmailLinkVerifiedDomain bool = false")
    expect(bicep).toContain("resource outboundEmailDomainExisting")
    expect(bicep).toContain("var outboundEmailDomainId = outboundEmailDomainExists ? outboundEmailDomainExisting!.id : outboundEmailDomain!.id")
    expect(bicep).toContain("outboundEmailDomainVerificationRecords")
    expect(bicep).toContain("outboundDeliveryEventSubscriptionName")
    expect(bicep).toContain("Microsoft.EventGrid/eventSubscriptions@2022-06-15")
    expect(bicep).toContain("'Microsoft.Communication.EmailDeliveryReportReceived'")
    expect(bicep).toContain("${mailWorkerUrl}/v1/outbound/events/azure-communication-services")

    expect(workflow).toContain("Determine outbound verified-domain link state")
    expect(workflow).toContain("outbound_email_domain_exists")
    expect(workflow).toContain("outbound_email_link_verified_domain")
    expect(workflow).toContain(".Domain.status")
    expect(workflow).toContain(".SPF.status")
    expect(workflow).toContain(".DKIM.status")
    expect(workflow).toContain(".DKIM2.status")
    expect(workflow).toContain("Domain resource already exists")
    expect(workflow).toContain("outboundEmailDomainExists=")
    expect(workflow).toContain("outboundEmailLinkVerifiedDomain=")
    expect(workflow).toContain("verificationStates")
    expect(workflow).toContain("linked only after DNS verification is complete")
    expect(workflow).toContain("mailWorkerUrl=\"$MAIL_WORKER_URL\"")

    expect(operations).toContain("Outbound native-agent mail uses Azure Communication Services Email")
    expect(operations).toContain("ordinary Slugger vault item")
    expect(operations).toContain("code must read only the explicit `credentialItem` and `credentialFields` binding")
    expect(operations).toContain("outbound-events/unmatched/")
    expect(operations).toContain("The deploy workflow first checks `Microsoft.Communication` and `Microsoft.EventGrid`")
    expect(operations).toContain("The deploy identity only needs subscription-level register permission when a provider is still unregistered.")
    expect(operations).toContain("The Event Grid delivery subscription is created by the deploy workflow")
    expect(operations).toContain("preserves the linked domain once verification is complete")
    expect(operations).toContain("treats an existing ACS custom domain as an existing resource")
    expect(operations).toContain("Domain, SPF, DKIM, and DKIM2")
  })
})
