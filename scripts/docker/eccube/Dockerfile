# EC-CUBE 4.3 for scripts/e2e-eccube.cjs only: the release tarball (checked against its published SHA-256), PHP 8.3 and
# Apache, SQLite. Not a production image.
FROM php:8.3-apache
RUN apt-get update && apt-get install -y --no-install-recommends libicu-dev libzip-dev libpng-dev libjpeg62-turbo-dev libfreetype6-dev curl \
 && docker-php-ext-configure gd --with-freetype --with-jpeg \
 && docker-php-ext-install -j"$(nproc)" intl zip gd opcache \
 && a2enmod rewrite \
 && sed -ri 's!AllowOverride None!AllowOverride All!' /etc/apache2/apache2.conf \
 && printf "memory_limit=1024M\nerror_reporting=24575\n" > /usr/local/etc/php/conf.d/eccube.ini \
 && rm -rf /var/lib/apt/lists/*
ARG ECCUBE=4.3.1-p1
ARG SHA256=5783ae3598a902a4bce1d59ea8592281f02f5306d253944dfb45c8cb58680ab4
RUN curl -fsSL -o /tmp/eccube.tgz "https://github.com/EC-CUBE/ec-cube/releases/download/${ECCUBE}/eccube-${ECCUBE}.tar.gz" \
 && echo "${SHA256}  /tmp/eccube.tgz" | sha256sum -c - \
 && tar -xzf /tmp/eccube.tgz -C /var/www/html --strip-components=1 \
 && rm /tmp/eccube.tgz \
 && chown -R www-data:www-data /var/www/html
