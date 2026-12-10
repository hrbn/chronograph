[**Chronograph API Reference**](../../../README.md)

***

[Chronograph API Reference](../../../README.md) / [@chronograph/sdk](../../README.md) / [index](../README.md) / ChronographClientOptions

# Interface: ChronographClientOptions

Defined in: [sdk/src/client.ts:18](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L18)

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="property-baseurl"></a> `baseUrl` | `string` | - | [sdk/src/client.ts:19](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L19) |
| <a id="property-headers"></a> `headers?` | `Record`\<`string`, `string`\> | - | [sdk/src/client.ts:20](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L20) |
| <a id="property-apikey"></a> `apiKey?` | `string` | Static tenant-scoped API key (`chg_live_...`), mutually exclusive with `oauth2` | [sdk/src/client.ts:22](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L22) |
| <a id="property-oauth2"></a> `oauth2?` | [`ChronographClientOAuth2Options`](ChronographClientOAuth2Options.md) | OAuth2 `client_credentials` configuration, mutually exclusive with `apiKey` | [sdk/src/client.ts:24](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L24) |
| <a id="property-codec"></a> `codec?` | [`PayloadCodec`](../../../protocol/index/interfaces/PayloadCodec.md) | - | [sdk/src/client.ts:25](https://github.com/hrbn/workflow-engine/blob/main/packages/sdk/src/client.ts#L25) |
