import { 
  SESClient, 
  CreateReceiptRuleSetCommand,
  CreateReceiptRuleCommand,
  UpdateReceiptRuleCommand,
  DeleteReceiptRuleCommand,
  DescribeReceiptRuleSetCommand,
  SetActiveReceiptRuleSetCommand,
  ReceiptRule,
  ReceiptAction
} from '@aws-sdk/client-ses'
import { isServiceEnded } from '@/lib/shutdown'

export interface EmailReceiptConfig {
  domain: string
  emailAddresses: string[]
  lambdaFunctionArn: string
  s3BucketName: string
  ruleSetName?: string
  // Catch-all configuration
  isCatchAll?: boolean
  catchAllWebhookId?: string
}

export interface ReceiptRuleResult {
  ruleName: string
  domain: string
  emailAddresses: string[]
  status: 'created' | 'updated' | 'failed'
  error?: string
  isCatchAll?: boolean
  catchAllWebhookId?: string
}

export interface CatchAllConfig {
  domain: string
  webhookId: string
  lambdaFunctionArn: string
  s3BucketName: string
  ruleSetName?: string
}

export interface BatchCatchAllConfig {
  domains: string[]  // Array of domains to add as catch-alls
  lambdaFunctionArn: string
  s3BucketName: string
  ruleSetName: string  // e.g., "inbound-catchall-domain-default"
  ruleName: string     // e.g., "batch-rule-001"
}

export interface BatchRuleResult {
  ruleName: string
  domainsAdded: string[]
  totalDomains: number
  status: 'created' | 'updated' | 'failed'
  error?: string
}

export class AWSSESReceiptRuleManager {
  private sesClient: SESClient
  private region: string

  constructor(region: string = 'us-east-2') {
    this.region = region
    this.sesClient = new SESClient({ region })
  }

  /**
   * Create or update receipt rules for a domain
   */
  async configureEmailReceiving(config: EmailReceiptConfig): Promise<ReceiptRuleResult> {
    const ruleSetName = config.ruleSetName || 'inbound-catchall-domain-default'
    const ruleName = `${config.domain}-rule`

    try {
      console.log(`🔧 SES Rules - Configuring email receiving for domain: ${config.domain}`)
      console.log(`📧 SES Rules - Email addresses: ${config.emailAddresses.join(', ')}`)
      
      // Ensure rule set exists
      await this.ensureRuleSetExists(ruleSetName)

      // Check if rule already exists
      const existingRule = await this.getRuleIfExists(ruleSetName, ruleName)
      
      // Merge existing recipients with new ones if rule exists
      let recipients = config.emailAddresses.length > 0 ? config.emailAddresses : [config.domain]
      
      if (existingRule && existingRule.Recipients) {
        // Get existing recipients
        const existingRecipients = existingRule.Recipients || []
        console.log(`📋 SES Rules - Existing recipients: ${existingRecipients.join(', ')}`)
        
        // Merge with new recipients (avoiding duplicates)
        const recipientSet = new Set([...existingRecipients, ...recipients])
        recipients = Array.from(recipientSet)
        console.log(`🔀 SES Rules - Merged recipients: ${recipients.join(', ')}`)
      }
      
      // Create receipt rule for the domain
      const rule: ReceiptRule = {
        Name: ruleName,
        Enabled: true,
        ScanEnabled: true, // SES spam and virus verdicts (spamVerdict/virusVerdict); delivery is unaffected
        Recipients: recipients,
        Actions: [
          // Store email in S3
          {
            S3Action: {
              BucketName: config.s3BucketName,
              ObjectKeyPrefix: `emails/${config.domain}/`,
              TopicArn: undefined // Optional: SNS topic for notifications
            }
          },
          // Invoke Lambda function
          {
            LambdaAction: {
              FunctionArn: config.lambdaFunctionArn,
              InvocationType: 'Event' // Async invocation
            }
          }
        ]
      }

      let status: 'created' | 'updated' | 'failed' = 'created'

      if (existingRule) {
        console.log(`🔄 SES Rules - Updating existing rule: ${ruleName}`)
        // Update existing rule
        const updateCommand = new UpdateReceiptRuleCommand({
          RuleSetName: ruleSetName,
          Rule: rule
        })
        await this.sesClient.send(updateCommand)
        status = 'updated'
      } else {
        console.log(`➕ SES Rules - Creating new rule: ${ruleName}`)
        // Create new rule
        const createCommand = new CreateReceiptRuleCommand({
          RuleSetName: ruleSetName,
          Rule: rule
        })
        await this.sesClient.send(createCommand)
        status = 'created'
      }

      // Set as active rule set
      await this.setActiveRuleSet(ruleSetName)

      console.log(`✅ SES Rules - Successfully ${status} rule for ${config.domain}`)

      return {
        ruleName,
        domain: config.domain,
        emailAddresses: recipients,
        status,
        isCatchAll: config.isCatchAll,
        catchAllWebhookId: config.catchAllWebhookId
      }
    } catch (error) {
      console.error('💥 SES Rules - Failed to configure email receiving:', error)
      return {
        ruleName,
        domain: config.domain,
        emailAddresses: config.emailAddresses,
        status: 'failed',
        error: error instanceof Error ? error.message : 'Unknown error',
        isCatchAll: config.isCatchAll,
        catchAllWebhookId: config.catchAllWebhookId
      }
    }
  }

  /**
   * Create or update a batch receipt rule with multiple domain catch-alls
   * Supports up to 500 domain catch-alls per rule
   */
  async configureBatchCatchAllRule(config: BatchCatchAllConfig): Promise<BatchRuleResult> {
    try {
      console.log(`🔧 SES Batch - Configuring batch catch-all rule: ${config.ruleName}`)
      console.log(`📧 SES Batch - Domains: ${config.domains.length} domains`)
      
      // Validate domain count
      if (config.domains.length > 500) {
        throw new Error(`Cannot add ${config.domains.length} domains to a single rule (max 500)`)
      }
      
      // Ensure rule set exists
      await this.ensureRuleSetExists(config.ruleSetName)
      
      // Check if rule already exists
      const existingRule = await this.getRuleIfExists(config.ruleSetName, config.ruleName)
      
      // Build recipients array with domain names (AWS SES uses just domain name for catch-all, not *@domain)
      const recipients = config.domains
      
      // If rule exists, merge with existing recipients
      let finalRecipients = recipients
      if (existingRule && existingRule.Recipients) {
        const existingRecipients = existingRule.Recipients || []
        console.log(`📋 SES Batch - Existing recipients: ${existingRecipients.length}`)
        
        // Merge and deduplicate
        const recipientSet = new Set([...existingRecipients, ...recipients])
        finalRecipients = Array.from(recipientSet)
        console.log(`🔀 SES Batch - Merged recipients: ${finalRecipients.length}`)
      }
      
      // Create receipt rule with batch catch-alls
      const rule: ReceiptRule = {
        Name: config.ruleName,
        Enabled: true,
        ScanEnabled: true,
        Recipients: finalRecipients,
        Actions: [
          // Store email in S3 (using batch-catchall prefix since multiple domains in one rule)
          {
            S3Action: {
              BucketName: config.s3BucketName,
              ObjectKeyPrefix: `emails/batch-catchall/`,  // Lambda will check this location
              TopicArn: undefined
            }
          },
          // Invoke Lambda function
          {
            LambdaAction: {
              FunctionArn: config.lambdaFunctionArn,
              InvocationType: 'Event'
            }
          }
        ]
      }
      
      let status: 'created' | 'updated' = 'created'
      
      if (existingRule) {
        console.log(`🔄 SES Batch - Updating existing rule: ${config.ruleName}`)
        const updateCommand = new UpdateReceiptRuleCommand({
          RuleSetName: config.ruleSetName,
          Rule: rule
        })
        await this.sesClient.send(updateCommand)
        status = 'updated'
      } else {
        console.log(`➕ SES Batch - Creating new rule: ${config.ruleName}`)
        const createCommand = new CreateReceiptRuleCommand({
          RuleSetName: config.ruleSetName,
          Rule: rule
        })
        await this.sesClient.send(createCommand)
        status = 'created'
      }
      
      console.log(`✅ SES Batch - Successfully ${status} rule ${config.ruleName} with ${finalRecipients.length} catch-alls`)
      
      return {
        ruleName: config.ruleName,
        domainsAdded: config.domains,
        totalDomains: finalRecipients.length,
        status
      }
    } catch (error) {
      console.error('💥 SES Batch - Failed to configure batch catch-all rule:', error)
      throw error
    }
  }

  /**
   * Remove receipt rule for a domain (legacy individual rules)
   */
  async removeEmailReceiving(domain: string, ruleSetName: string = 'inbound-catchall-domain-default'): Promise<boolean> {
    try {
      const ruleName = `${domain}-rule`
      
      const command = new DeleteReceiptRuleCommand({
        RuleSetName: ruleSetName,
        RuleName: ruleName
      })

      await this.sesClient.send(command)
      return true
    } catch (error) {
      console.error('Failed to remove receipt rule:', error)
      return false
    }
  }
  
  /**
   * Remove a domain from a batch catch-all rule
   * This removes the domain from the Recipients array of the rule, keeping other domains intact
   */
  async removeDomainFromBatchRule(config: {
    domain: string
    ruleSetName: string
    ruleName: string
  }): Promise<{ success: boolean; remainingDomains: number; error?: string }> {
    try {
      console.log(`🔧 SES Batch - Removing domain ${config.domain} from batch rule: ${config.ruleName}`)
      
      // Get existing rule
      const existingRule = await this.getRuleIfExists(config.ruleSetName, config.ruleName)
      
      if (!existingRule) {
        console.log(`⚠️ SES Batch - Rule ${config.ruleName} not found`)
        return { success: false, remainingDomains: 0, error: 'Rule not found' }
      }
      
      const existingRecipients = existingRule.Recipients || []
      console.log(`📋 SES Batch - Current recipients: ${existingRecipients.length}`)
      
      // Remove the domain from recipients
      const updatedRecipients = existingRecipients.filter(r => r !== config.domain)
      
      if (updatedRecipients.length === existingRecipients.length) {
        console.log(`⚠️ SES Batch - Domain ${config.domain} not found in rule ${config.ruleName}`)
        return { success: true, remainingDomains: updatedRecipients.length } // Not an error, just wasn't there
      }
      
      console.log(`📋 SES Batch - Updated recipients: ${updatedRecipients.length}`)
      
      // Update the rule with remaining recipients
      // An enabled rule with no recipients matches every verified domain, so disable it instead
      const updatedRule: ReceiptRule = {
        ...existingRule,
        ScanEnabled: true,
        Recipients: updatedRecipients,
        Enabled: updatedRecipients.length > 0 ? existingRule.Enabled : false
      }
      
      const updateCommand = new UpdateReceiptRuleCommand({
        RuleSetName: config.ruleSetName,
        Rule: updatedRule
      })
      
      await this.sesClient.send(updateCommand)
      
      console.log(`✅ SES Batch - Successfully removed domain ${config.domain} from rule ${config.ruleName}`)
      
      return { success: true, remainingDomains: updatedRecipients.length }
    } catch (error) {
      console.error(`💥 SES Batch - Failed to remove domain from batch rule:`, error)
      return { 
        success: false, 
        remainingDomains: 0, 
        error: error instanceof Error ? error.message : 'Unknown error' 
      }
    }
  }

  /**
   * Check if a rule exists and return it
   */
  async getRuleIfExists(ruleSetName: string, ruleName: string): Promise<ReceiptRule | null> {
    try {
      const command = new DescribeReceiptRuleSetCommand({
        RuleSetName: ruleSetName
      })
      const response = await this.sesClient.send(command)
      
      const existingRule = response.Rules?.find(rule => rule.Name === ruleName)
      return existingRule || null
    } catch (error) {
      console.log(`📋 SES Rules - Rule set ${ruleSetName} does not exist or rule ${ruleName} not found`)
      return null
    }
  }

  /**
   * Ensure rule set exists, create if it doesn't
   */
  private async ensureRuleSetExists(ruleSetName: string): Promise<void> {
    try {
      // Try to describe the rule set
      await this.sesClient.send(new DescribeReceiptRuleSetCommand({
        RuleSetName: ruleSetName
      }))
    } catch (error) {
      // Rule set doesn't exist, create it
      if (error instanceof Error && error.name === 'RuleSetDoesNotExistException') {
        await this.sesClient.send(new CreateReceiptRuleSetCommand({
          RuleSetName: ruleSetName
        }))
      } else {
        throw error
      }
    }
  }

  /**
   * Set the active rule set
   */
  private async setActiveRuleSet(ruleSetName: string): Promise<void> {
    // Receiving is turned off by deactivating the rule set when the service ends; never turn it back on.
    if (isServiceEnded()) return
    await this.sesClient.send(new SetActiveReceiptRuleSetCommand({
      RuleSetName: ruleSetName
    }))
  }

  /**
   * Get Lambda function ARN for the current region
   */
  static getLambdaFunctionArn(functionName: string, accountId: string, region: string): string {
    return `arn:aws:lambda:${region}:${accountId}:function:${functionName}`
  }

  /**
   * Validate email address format
   */
  static isValidEmailAddress(email: string): boolean {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    return emailRegex.test(email)
  }

  /**
   * Extract domain from email address
   */
  static extractDomain(email: string): string {
    return email.split('@')[1] || ''
  }

  /**
   * Configure catch-all email receiving for a domain
   * This creates a receipt rule that captures ALL emails sent to the domain
   * @param preserveIndividualRules - If true, keeps existing individual email rules (for mixed mode)
   */
  async configureCatchAllDomain(config: CatchAllConfig & { preserveIndividualRules?: boolean }): Promise<ReceiptRuleResult> {
    const ruleSetName = config.ruleSetName || 'inbound-catchall-domain-default'
    const ruleName = `${config.domain}-catchall-rule`
    const individualRuleName = `${config.domain}-rule`

    try {
      console.log(`🌐 SES Rules - Configuring catch-all for domain: ${config.domain}`)
      console.log(`🪝 SES Rules - Webhook ID: ${config.webhookId}`)
      console.log(`🔀 SES Rules - Preserve individual rules: ${config.preserveIndividualRules || false}`)
      
      // Ensure rule set exists
      await this.ensureRuleSetExists(ruleSetName)

      // Only remove individual rules if not preserving them (backward compatibility)
      if (!config.preserveIndividualRules) {
        // CRITICAL: Remove individual email rule if it exists
        // This prevents rule precedence conflicts (legacy behavior)
        const existingIndividualRule = await this.getRuleIfExists(ruleSetName, individualRuleName)
        if (existingIndividualRule) {
          console.log(`🗑️ SES Rules - Removing individual email rule to prevent conflicts: ${individualRuleName}`)
          await this.sesClient.send(new DeleteReceiptRuleCommand({
            RuleSetName: ruleSetName,
            RuleName: individualRuleName
          }))
        }
      } else {
        console.log(`🔄 SES Rules - Preserving existing individual email rules for mixed mode`)
      }

      // Create receipt rule for catch-all
      // According to AWS SES docs, use just the domain name (not *@domain) for catch-all
      const rule: ReceiptRule = {
        Name: ruleName,
        Enabled: true,
        ScanEnabled: true,
        Recipients: [config.domain], // Just the domain name catches all emails to this domain
        Actions: [
          // Store email in S3
          {
            S3Action: {
              BucketName: config.s3BucketName,
              ObjectKeyPrefix: `emails/${config.domain}/catchall/`,
              TopicArn: undefined
            }
          },
          // Invoke Lambda function with catch-all metadata
          {
            LambdaAction: {
              FunctionArn: config.lambdaFunctionArn,
              InvocationType: 'Event'
            }
          }
        ]
      }

      // Check if catch-all rule already exists
      const existingCatchAllRule = await this.getRuleIfExists(ruleSetName, ruleName)
      let status: 'created' | 'updated' | 'failed' = 'created'

      if (existingCatchAllRule) {
        console.log(`🔄 SES Rules - Updating existing catch-all rule: ${ruleName}`)
        const updateCommand = new UpdateReceiptRuleCommand({
          RuleSetName: ruleSetName,
          Rule: rule
        })
        await this.sesClient.send(updateCommand)
        status = 'updated'
      } else {
        console.log(`➕ SES Rules - Creating new catch-all rule: ${ruleName}`)
        const createCommand = new CreateReceiptRuleCommand({
          RuleSetName: ruleSetName,
          Rule: rule
        })
        await this.sesClient.send(createCommand)
        status = 'created'
      }

      // Set as active rule set
      await this.setActiveRuleSet(ruleSetName)

      console.log(`✅ SES Rules - Successfully ${status} catch-all rule for ${config.domain}`)

      return {
        ruleName,
        domain: config.domain,
        emailAddresses: [config.domain], // Just the domain name for catch-all
        status,
        isCatchAll: true,
        catchAllWebhookId: config.webhookId
      }
    } catch (error) {
      console.error('💥 SES Rules - Failed to configure catch-all:', error)
      return {
        ruleName,
        domain: config.domain,
        emailAddresses: [config.domain], // Just the domain name for catch-all
        status: 'failed',
        error: error instanceof Error ? error.message : 'Unknown error',
        isCatchAll: true,
        catchAllWebhookId: config.webhookId
      }
    }
  }

  /**
   * Remove catch-all receipt rule for a domain
   */
  async removeCatchAllDomain(domain: string, ruleSetName: string = 'inbound-catchall-domain-default'): Promise<boolean> {
    try {
      const ruleName = `${domain}-catchall-rule`
      
      const command = new DeleteReceiptRuleCommand({
        RuleSetName: ruleSetName,
        RuleName: ruleName
      })

      await this.sesClient.send(command)
      console.log(`✅ SES Rules - Successfully removed catch-all rule for ${domain}`)
      return true
    } catch (error) {
      console.error('Failed to remove catch-all receipt rule:', error)
      return false
    }
  }

  /**
   * Check if a domain has catch-all configured
   */
  async isCatchAllConfigured(domain: string, ruleSetName: string = 'inbound-catchall-domain-default'): Promise<boolean> {
    const ruleName = `${domain}-catchall-rule`
    const existingRule = await this.getRuleIfExists(ruleSetName, ruleName)
    return existingRule !== null
  }

  /**
   * Get all rules for a domain (both individual and catch-all)
   */
  async getDomainRules(domain: string, ruleSetName: string = 'inbound-catchall-domain-default'): Promise<{
    individualRule: ReceiptRule | null
    catchAllRule: ReceiptRule | null
  }> {
    const individualRuleName = `${domain}-rule`
    const catchAllRuleName = `${domain}-catchall-rule`
    
    const individualRule = await this.getRuleIfExists(ruleSetName, individualRuleName)
    const catchAllRule = await this.getRuleIfExists(ruleSetName, catchAllRuleName)
    
    return {
      individualRule,
      catchAllRule
    }
  }

  /**
   * Configure mixed mode: both specific email addresses AND catch-all for a domain
   * This creates both individual email rules and a catch-all rule with proper precedence
   */
  async configureMixedMode(config: {
    domain: string
    emailAddresses: string[]
    catchAllWebhookId: string
    lambdaFunctionArn: string
    s3BucketName: string
    ruleSetName?: string
  }): Promise<{
    individualRule?: ReceiptRuleResult
    catchAllRule: ReceiptRuleResult
  }> {
    const ruleSetName = config.ruleSetName || 'inbound-catchall-domain-default'
    
    try {
      console.log(`🔀 SES Rules - Configuring mixed mode for domain: ${config.domain}`)
      console.log(`📧 SES Rules - Individual emails: ${config.emailAddresses.join(', ')}`)
      console.log(`🌐 SES Rules - Catch-all webhook: ${config.catchAllWebhookId}`)
      
      let individualRule: ReceiptRuleResult | undefined
      
      // Step 1: Configure individual email rules if there are any
      if (config.emailAddresses.length > 0) {
        individualRule = await this.configureEmailReceiving({
          domain: config.domain,
          emailAddresses: config.emailAddresses,
          lambdaFunctionArn: config.lambdaFunctionArn,
          s3BucketName: config.s3BucketName,
          ruleSetName
        })
        console.log(`✅ SES Rules - Individual email rules configured: ${individualRule.status}`)
      }
      
      // Step 2: Configure catch-all rule (preserving individual rules)
      const catchAllRule = await this.configureCatchAllDomain({
        domain: config.domain,
        webhookId: config.catchAllWebhookId,
        lambdaFunctionArn: config.lambdaFunctionArn,
        s3BucketName: config.s3BucketName,
        ruleSetName,
        preserveIndividualRules: true // This is the key - preserve existing individual rules
      })
      console.log(`✅ SES Rules - Catch-all rule configured: ${catchAllRule.status}`)
      
      return {
        individualRule,
        catchAllRule
      }
      
    } catch (error) {
      console.error(`❌ SES Rules - Error configuring mixed mode for ${config.domain}:`, error)
      throw error
    }
  }

  /**
   * Restore individual email rules when disabling catch-all
   * This recreates the individual email rule with existing email addresses
   */
  async restoreIndividualEmailRules(
    domain: string, 
    emailAddresses: string[], 
    lambdaFunctionArn: string, 
    s3BucketName: string,
    ruleSetName: string = 'inbound-catchall-domain-default'
  ): Promise<ReceiptRuleResult> {
    const ruleName = `${domain}-rule`

    try {
      console.log(`🔄 SES Rules - Restoring individual email rules for domain: ${domain}`)
      console.log(`📧 SES Rules - Email addresses: ${emailAddresses.join(', ')}`)
      
      // Only restore if there are email addresses to restore
      if (emailAddresses.length === 0) {
        console.log(`⚠️ SES Rules - No email addresses to restore for ${domain}`)
        return {
          ruleName,
          domain,
          emailAddresses: [],
          status: 'created',
          isCatchAll: false
        }
      }

      // Create receipt rule for individual emails
      const rule: ReceiptRule = {
        Name: ruleName,
        Enabled: true,
        ScanEnabled: true,
        Recipients: emailAddresses,
        Actions: [
          // Store email in S3
          {
            S3Action: {
              BucketName: s3BucketName,
              ObjectKeyPrefix: `emails/${domain}/`,
              TopicArn: undefined
            }
          },
          // Invoke Lambda function
          {
            LambdaAction: {
              FunctionArn: lambdaFunctionArn,
              InvocationType: 'Event'
            }
          }
        ]
      }

      console.log(`➕ SES Rules - Creating individual email rule: ${ruleName}`)
      const createCommand = new CreateReceiptRuleCommand({
        RuleSetName: ruleSetName,
        Rule: rule
      })
      await this.sesClient.send(createCommand)

      // Set as active rule set
      await this.setActiveRuleSet(ruleSetName)

      console.log(`✅ SES Rules - Successfully restored individual email rules for ${domain}`)

      return {
        ruleName,
        domain,
        emailAddresses,
        status: 'created',
        isCatchAll: false
      }
    } catch (error) {
      console.error('💥 SES Rules - Failed to restore individual email rules:', error)
      return {
        ruleName,
        domain,
        emailAddresses,
        status: 'failed',
        error: error instanceof Error ? error.message : 'Unknown error',
        isCatchAll: false
      }
    }
  }
} 