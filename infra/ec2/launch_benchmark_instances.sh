#!/usr/bin/env bash
# Launch benchmark instances cloned from the running DeepTrace host, or terminate them.
#
#   SOURCE_INSTANCE=i-0abc... infra/ec2/launch_benchmark_instances.sh launch [type ...]
#   infra/ec2/launch_benchmark_instances.sh eips        # public IPs, when the subnet gives none
#   infra/ec2/launch_benchmark_instances.sh list
#   infra/ec2/launch_benchmark_instances.sh terminate   # also releases those Elastic IPs
#
# launch: makes an AMI of SOURCE_INSTANCE (code, model assets, built images) unless AMI_ID is set, then
#         starts one instance per type with the source's subnet, security groups, key pair and instance
#         role, a 100 GB gp3 root volume and IMDSv2 with hop limit 2 (docs/deployment/aws-deployment.md).
#         Default types: g4dn.xlarge c7i.2xlarge m7i.2xlarge c7i.xlarge (the source g5 is the baseline).
# Everything launched is tagged Project=deeptrace-bench, which is what list and terminate act on.
#
# Optional env: AWS_REGION / AWS_PROFILE, AMI_ID (skip the image step), DRY_RUN=1 (permission check only).
set -euo pipefail

TAG=deeptrace-bench
cmd=${1:-}; shift || true

case "$cmd" in
launch)
  : "${SOURCE_INSTANCE:?set SOURCE_INSTANCE to the current DeepTrace instance id}"
  types=("$@"); [ ${#types[@]} -gt 0 ] || types=(g4dn.xlarge c7i.2xlarge m7i.2xlarge c7i.xlarge)

  read -r subnet key profile < <(aws ec2 describe-instances --instance-ids "$SOURCE_INSTANCE" \
    --query 'Reservations[0].Instances[0].[SubnetId,KeyName||`None`,IamInstanceProfile.Arn||`None`]' --output text)
  sgs=$(aws ec2 describe-instances --instance-ids "$SOURCE_INSTANCE" \
    --query 'Reservations[0].Instances[0].SecurityGroups[].GroupId' --output text)
  echo "source $SOURCE_INSTANCE: subnet=$subnet sgs=$sgs key=$key profile=$profile"

  if [ -z "${AMI_ID:-}" ] && [ -z "${DRY_RUN:-}" ]; then
    # --no-reboot keeps the host serving; Postgres data in the image may be mid-write, fine for a benchmark.
    AMI_ID=$(aws ec2 create-image --instance-id "$SOURCE_INSTANCE" --no-reboot \
      --name "$TAG-$(date +%Y%m%d-%H%M%S)" \
      --tag-specifications "ResourceType=image,Tags=[{Key=Project,Value=$TAG}]" \
                           "ResourceType=snapshot,Tags=[{Key=Project,Value=$TAG}]" \
      --query ImageId --output text)
    echo "creating $AMI_ID (usually 5-15 min) ..."
    # The CLI waiter gives up after 10 minutes; a 100 GB image often takes longer.
    until aws ec2 wait image-available --image-ids "$AMI_ID" 2>/dev/null; do
      state=$(aws ec2 describe-images --image-ids "$AMI_ID" --query 'Images[0].State' --output text)
      [ "$state" = failed ] && { echo "$AMI_ID failed" >&2; exit 1; }
      echo "  $AMI_ID still $state ..."
    done
  fi
  : "${AMI_ID:=$(aws ec2 describe-instances --instance-ids "$SOURCE_INSTANCE" \
    --query 'Reservations[0].Instances[0].ImageId' --output text)}"

  ids=()
  for type in "${types[@]}"; do
    args=(--image-id "$AMI_ID" --instance-type "$type" --subnet-id "$subnet" --security-group-ids $sgs
      --block-device-mappings 'DeviceName=/dev/sda1,Ebs={VolumeSize=100,VolumeType=gp3,DeleteOnTermination=true}'
      --metadata-options HttpTokens=required,HttpPutResponseHopLimit=2,HttpEndpoint=enabled
      --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$TAG-$type},{Key=Project,Value=$TAG}]"
                           "ResourceType=volume,Tags=[{Key=Project,Value=$TAG}]"
      --query 'Instances[0].InstanceId' --output text)
    [ "$key" != None ] && args+=(--key-name "$key")
    [ "$profile" != None ] && args+=(--iam-instance-profile "Arn=$profile")
    [ -n "${DRY_RUN:-}" ] && args+=(--dry-run)
    if id=$(aws ec2 run-instances "${args[@]}" 2>&1); then
      echo "$type -> $id"; ids+=("$id")
    elif [[ $id == *DryRunOperation* ]]; then
      echo "$type: dry run OK"
    else
      echo "$type FAILED: $id" >&2
    fi
  done
  [ ${#ids[@]} -gt 0 ] || exit 0
  aws ec2 wait instance-running --instance-ids "${ids[@]}"
  "$0" list
  ;;
list)
  aws ec2 describe-instances --filters "Name=tag:Project,Values=$TAG" \
    "Name=instance-state-name,Values=pending,running,stopping,stopped" \
    --query 'Reservations[].Instances[].[Tags[?Key==`Name`]|[0].Value,InstanceId,InstanceType,State.Name,PublicIpAddress,PrivateIpAddress]' \
    --output table
  ;;
eips)
  # The subnet does not auto-assign public IPs. Give each benchmark instance a tagged Elastic IP so it can
  # be reached over SSH; terminate releases them.
  for id in $(aws ec2 describe-instances --filters "Name=tag:Project,Values=$TAG" "Name=instance-state-name,Values=running" \
      --query 'Reservations[].Instances[?PublicIpAddress==`null`].InstanceId' --output text); do
    alloc=$(aws ec2 allocate-address --domain vpc \
      --tag-specifications "ResourceType=elastic-ip,Tags=[{Key=Project,Value=$TAG}]" --query AllocationId --output text)
    aws ec2 associate-address --instance-id "$id" --allocation-id "$alloc" >/dev/null && echo "$id <- $alloc"
  done
  "$0" list
  ;;
terminate)
  ids=$(aws ec2 describe-instances --filters "Name=tag:Project,Values=$TAG" \
    "Name=instance-state-name,Values=pending,running,stopping,stopped" \
    --query 'Reservations[].Instances[].InstanceId' --output text)
  [ -n "$ids" ] && aws ec2 terminate-instances --instance-ids $ids --query 'TerminatingInstances[].[InstanceId,CurrentState.Name]' --output text
  for alloc in $(aws ec2 describe-addresses --filters "Name=tag:Project,Values=$TAG" --query 'Addresses[].AllocationId' --output text); do
    assoc=$(aws ec2 describe-addresses --allocation-ids "$alloc" --query 'Addresses[0].AssociationId' --output text)
    [ "$assoc" != None ] && aws ec2 disassociate-address --association-id "$assoc"
    aws ec2 release-address --allocation-id "$alloc" && echo "released $alloc"
  done
  echo "To also delete the benchmark AMI and its snapshots:"
  echo "  aws ec2 describe-images --owners self --filters Name=tag:Project,Values=$TAG --query 'Images[].[ImageId,BlockDeviceMappings[].Ebs.SnapshotId]'"
  echo "  aws ec2 deregister-image --image-id <ami>; aws ec2 delete-snapshot --snapshot-id <snap>"
  ;;
*)
  sed -n '2,15p' "$0"; exit 1 ;;
esac
