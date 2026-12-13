from django.urls import path

from . import views

urlpatterns = [
    path("", views.index),
    path("orders", views.create),
    path("orders/<str:token>", views.show, name="order"),
    path("yenrail/webhook", views.webhook),
]
