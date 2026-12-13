# A fresh Rails 8 app for scripts/e2e-rails.cjs only (development mode, SQLite). examples/rails is mounted over it
# at run time. Not a production image.
FROM ruby:3.3
RUN gem install rails -v "~> 8.0" --no-document \
 && rails new /app --minimal --skip-git --skip-docker --skip-test --skip-system-test --skip-kamal --skip-thruster --skip-solid \
 && cd /app && bundle exec rails runner 'puts Rails.version'
WORKDIR /app
EXPOSE 3000
