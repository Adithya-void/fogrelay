FROM public.ecr.aws/lambda/python:3.11

RUN pip install --no-cache-dir \
    opencv-python-headless==4.10.0.84 \
    numpy==1.26.4 \
    boto3==1.35.99

COPY fog_metrics.py ${LAMBDA_TASK_ROOT}/
COPY app.py ${LAMBDA_TASK_ROOT}/

CMD ["app.handler"]
