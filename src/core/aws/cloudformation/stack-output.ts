import {
  CloudFormationClient,
  DescribeStacksCommand,
} from '@aws-sdk/client-cloudformation';
import { getAwsOptions } from '@core/aws/iam';
import {
  type AwsProviderExtended,
  MissingStackOutputError,
  StackOutputError,
} from '@shared';

interface ResolveStackOutputOptions {
  provider: AwsProviderExtended;
  outputKey: string;
}

export async function resolveStackOutput(
  options: ResolveStackOutputOptions,
): Promise<string> {
  const { provider, outputKey } = options;
  const awsOptions = getAwsOptions(provider);
  const cfn = new CloudFormationClient({
    region: awsOptions.region,
    credentials: awsOptions.credentials,
  });

  const stackName = provider.naming['getStackName']?.();
  if (!stackName) {
    throw new StackOutputError(
      `Failed to resolve stack output '${outputKey}': stack name not found`,
    );
  }

  const result = await cfn.send(
    new DescribeStacksCommand({ StackName: stackName }),
  );

  const outputs = result.Stacks?.[0]?.Outputs;
  if (!outputs) {
    throw new StackOutputError(
      `Failed to resolve stack output '${outputKey}' in stack '${stackName}'`,
    );
  }

  const output = outputs.find((e) => e.OutputKey === outputKey);
  if (!output?.OutputValue) {
    throw new MissingStackOutputError(
      `Output key '${outputKey}' not found in stack '${stackName}'`,
    );
  }

  return output.OutputValue;
}
