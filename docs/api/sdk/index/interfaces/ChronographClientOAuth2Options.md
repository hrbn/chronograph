[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/sdk](../../README.md) / [index](../README.md) / ChronographClientOAuth2Options

# Interface: ChronographClientOAuth2Options

Defined in: [sdk/src/client.ts:9](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L9)

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="property-clientid"></a> `clientId` | `string` | - | [sdk/src/client.ts:10](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L10) |
| <a id="property-clientsecret"></a> `clientSecret` | `string` | - | [sdk/src/client.ts:11](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L11) |
| <a id="property-tokenurl"></a> `tokenUrl?` | `string` | Optional OAuth2 token endpoint URL; defaults to `${baseUrl}/v1/oauth/token` | [sdk/src/client.ts:13](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L13) |
| <a id="property-refreshfraction"></a> `refreshFraction?` | `number` | Fraction of TTL elapsed before proactive background refresh (default 0.75, clamped to [0.2, 0.75]) | [sdk/src/client.ts:15](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L15) |
