# A fresh Laravel app (13 when written) for scripts/e2e-frameworks.cjs only (SQLite, php artisan serve). examples/laravel is copied
# over it at run time. Not a production image.
FROM php:8.3-cli
RUN apt-get update && apt-get install -y --no-install-recommends git unzip libzip-dev && docker-php-ext-install zip && rm -rf /var/lib/apt/lists/*
COPY --from=composer:2 /usr/bin/composer /usr/bin/composer
RUN composer create-project laravel/laravel /app --no-interaction --prefer-dist && cd /app && php artisan --version
WORKDIR /app
EXPOSE 8000
