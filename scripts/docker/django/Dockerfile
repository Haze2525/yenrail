# A fresh Django project for scripts/e2e-frameworks.cjs only (SQLite, runserver). examples/django is copied in at
# run time. Not a production image.
FROM python:3.12-slim
RUN pip install --no-cache-dir "django>=5,<6" && mkdir /app && django-admin startproject mysite /app && python -c "import django; print(django.get_version())"
WORKDIR /app
EXPOSE 8000
